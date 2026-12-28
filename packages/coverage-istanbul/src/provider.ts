import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  KnownCoverageStructure,
  NormalizedCoverageOptions,
  CoverageProvider as RstestCoverageProvider,
} from '@rstest/core';
import type { CoverageMap, FileCoverageData } from 'istanbul-lib-coverage';
import type { ReportBase } from 'istanbul-lib-report';
import {
  createFastCoverageMap,
  type IstanbulFileCoverageData,
  mapWithConcurrency,
  readInitialCoverage,
  registerSourceMapURL,
  transformCoverage,
} from './utils';

const UNTESTED_FILES_CONCURRENCY = 4;

type StructureKey = 'statementMap' | 'fnMap' | 'branchMap';
type Structure = Pick<IstanbulFileCoverageData, StructureKey>;

const structureKey = (path: string, hash: string): string =>
  JSON.stringify([path, hash]);

type CounterBuffer = Uint8Array | Float64Array;

type RawCoverage = {
  full: IstanbulFileCoverageData[];
  deltas?: { keys: string[]; counts: CounterBuffer };
  packed: (Omit<IstanbulFileCoverageData, StructureKey> & { hash: string })[];
};

type CoverageReporterConstructor = new (
  options: Record<string, unknown>,
) => ReportBase;

type CoverageGlobal = typeof globalThis & {
  __coverage__?: Record<string, IstanbulFileCoverageData>;
};

// SWC keeps the file object in its module closure. Install the accessors once
// and re-register only modules touched in this test file. Never retain an old
// global coverage map: it may contain unrelated (and now unloaded) modules.
type Hits = Pick<IstanbulFileCoverageData, 's' | 'f' | 'b' | 'bT'>;
const reused = new WeakMap<IstanbulFileCoverageData, { active: boolean }>();

function prepareForReuse(
  file: IstanbulFileCoverageData,
  global: CoverageGlobal,
): void {
  const previous = reused.get(file);
  if (previous) {
    previous.active = false;
    return;
  }
  const state = { active: false };
  reused.set(file, state);
  const { s, f, b, bT } = file;
  const hits = { s, f, b, bT };
  const statements = Object.keys(s);
  const functions = Object.keys(f);
  const branches = [...Object.values(b), ...Object.values(bT ?? {})];
  for (const key of ['s', 'f', 'b', 'bT'] as const) {
    const counters = hits[key];
    if (!counters) continue;
    Object.defineProperty(file, key, {
      get() {
        if (!state.active) {
          const coverage = global.__coverage__;
          if (!coverage) return counters;
          // A fresh import may have registered the same version first.
          const current = coverage[file.path];
          if (current && current !== file && current.hash === file.hash) {
            return current[key];
          }
          for (const id of statements) s[id] = 0;
          for (const id of functions) f[id] = 0;
          for (const branch of branches) {
            for (let i = 0; i < branch.length; i++) branch[i] = 0;
          }
          coverage[file.path] = file;
          state.active = true;
        }
        return counters;
      },
    });
  }
}

// The legacy and full paths must detach their counters before the next reset.
function snapshot(file: IstanbulFileCoverageData): IstanbulFileCoverageData {
  const clone = (branches: Hits['b']) =>
    Object.fromEntries(
      Object.entries(branches).map(([id, values]) => [id, values.slice()]),
    );
  return {
    ...file,
    s: { ...file.s },
    f: { ...file.f },
    b: clone(file.b),
    ...(file.bT && { bT: clone(file.bT) }),
  };
}

// Known SWC structures have dense numeric IDs. Keep the unusual cases on
// the normal packed path. The layout belongs to the original hash, even if
// a different project later causes Istanbul to renumber the live map.
type Layout = {
  key: string;
  statements: number;
  functions: number;
  branches: number[];
  size: number;
};
const layouts = new WeakMap<IstanbulFileCoverageData, Layout | null>();

function layoutFor(file: IstanbulFileCoverageData): Layout | null {
  const cached = layouts.get(file);
  if (cached !== undefined) return cached;
  const denseLength = (values: object) => {
    const keys = Object.keys(values);
    return keys.every((key, i) => key === String(i)) ? keys.length : -1;
  };
  const statements = denseLength(file.s);
  const functions = denseLength(file.f);
  if (statements < 0 || functions < 0 || denseLength(file.b) < 0) {
    layouts.set(file, null);
    return null;
  }

  const branches = Object.values(file.b).map((values) => values.length);
  const size = branches.reduce(
    (n, length) => n + length,
    statements + functions,
  );
  const layout = {
    key: structureKey(file.path, file.hash!),
    statements,
    functions,
    branches,
    size,
  };
  layouts.set(file, layout);
  return layout;
}

function flatten(
  { s, f, b }: Hits,
  layout: Layout,
  counts: Float64Array,
  offset: number,
): number {
  for (let i = 0; i < layout.statements; i++) counts[offset++] = s[i]!;
  for (let i = 0; i < layout.functions; i++) counts[offset++] = f[i]!;
  for (let i = 0; i < layout.branches.length; i++) {
    const values = b[i]!;
    for (let j = 0; j < values.length; j++) counts[offset++] = values[j]!;
  }
  return offset;
}

// Most files hit each counter only a few times. Never truncate a hot loop.
function compact(counts: Float64Array): CounterBuffer {
  for (let i = 0; i < counts.length; i++) {
    if ((counts[i]! & 255) !== counts[i]) return counts;
  }
  return new Uint8Array(counts);
}

function addCounts(
  target: Hits,
  layout: Layout,
  counts: CounterBuffer,
  offset: number,
): void {
  const { s, f, b } = target;

  for (let i = 0; i < layout.statements; i++)
    s[i] = (s[i] ?? 0) + counts[offset++]!;
  for (let i = 0; i < layout.functions; i++)
    f[i] = (f[i] ?? 0) + counts[offset++]!;
  for (let i = 0; i < layout.branches.length; i++) {
    const values = (b[i] ??= []);
    for (let j = 0; j < layout.branches[i]!; j++)
      values[j] = (values[j] ?? 0) + counts[offset++]!;
  }
}

export class CoverageProvider implements RstestCoverageProvider {
  readonly supportsDeferredCoverageFinalization = true;
  readonly needsCollectAssets = false;

  private coverageMap: CoverageMap | null = null;
  private reuseModules = false;
  private coverageGlobal: CoverageGlobal = globalThis;
  private registries = new WeakMap<
    CoverageMap,
    Map<
      string,
      { structure: KnownCoverageStructure & Structure; layout: Layout | null }
    >
  >();
  // Cache to avoid redundant readFile calls in generateCoverageForUntestedFiles and generateReports.
  private sourcemapUrlCache = new Map<string, string | undefined>();

  constructor(
    private options: NormalizedCoverageOptions,
    private root?: string,
  ) {}

  init(options?: Parameters<RstestCoverageProvider['init']>[0]): void {
    this.reuseModules = options?.reuseModules ?? false;
    this.coverageGlobal = options?.global ?? globalThis;
    this.coverageGlobal.__coverage__ = this.coverageGlobal.__coverage__ || {};
  }

  async generateCoverageForUntestedFiles({
    environmentName,
    files,
  }: {
    environmentName: string;
    files: string[];
  }): Promise<FileCoverageData[]> {
    const { transformCoverage } = await import('./plugin');

    const { readFile } = await import('node:fs/promises');

    return mapWithConcurrency(
      files,
      UNTESTED_FILES_CONCURRENCY,
      async (file) => {
        try {
          const content = await readFile(file, 'utf-8');
          const { code } = await transformCoverage(
            environmentName,
            content,
            file,
            this.options,
          );
          registerSourceMapURL(file, code, this.sourcemapUrlCache);
          return readInitialCoverage(code);
        } catch (e) {
          console.error(
            `Can not generate coverage for untested file, file: ${file}, error: ${e}`,
          );
          process.exitCode = 1;
          return undefined;
        }
      },
    ).then((results) => results.filter((r): r is FileCoverageData => !!r));
  }

  createCoverageMap(): CoverageMap {
    return createFastCoverageMap();
  }

  collectRaw(
    options?: Parameters<RstestCoverageProvider['collect']>[0],
  ): RawCoverage | null {
    if (!this.coverageGlobal.__coverage__) return null;
    const files: IstanbulFileCoverageData[] = Object.values(
      this.coverageGlobal.__coverage__,
    );
    const known = new Set(
      options?.knownCoverageStructures?.map(({ path, hash }) =>
        structureKey(path, hash),
      ),
    );

    const payload: RawCoverage = { full: [], packed: [] };
    const batch: { file: IstanbulFileCoverageData; layout: Layout }[] = [];
    let size = 0;
    for (const file of files) {
      const { hash } = file;
      const layout =
        this.reuseModules && hash && known.size && !file.bT && !file.all
          ? layoutFor(file)
          : null;
      if (!hash || !known.has(layout?.key ?? structureKey(file.path, hash))) {
        payload.full.push(this.reuseModules ? snapshot(file) : file);
        continue;
      }
      if (layout) {
        batch.push({ file, layout });
        size += layout.size;
        continue;
      }
      const {
        statementMap: _statementMap,
        fnMap: _fnMap,
        branchMap: _branchMap,
        ...packed
      } = this.reuseModules ? snapshot(file) : file;
      payload.packed.push({ ...packed, hash });
    }
    if (batch.length) {
      // One contiguous vector per test file, preserving JS number precision.
      // Never wait for a later task to flush a completed file's coverage.
      const counts = new Float64Array(size);
      const keys: string[] = [];
      let offset = 0;
      for (const { file, layout } of batch) {
        keys.push(layout.key);
        offset = flatten(file, layout, counts, offset);
      }
      payload.deltas = { keys, counts: compact(counts) };
    }
    return payload;
  }

  getKnownCoverageStructures(map: CoverageMap): KnownCoverageStructure[] {
    return Array.from(
      this.registries.get(map)?.values() ?? [],
      ({ structure: { path, hash } }) => ({ path, hash }),
    );
  }

  mergeRawCoverage(map: CoverageMap, raw: unknown): void {
    // Core transports opaque data between instances of this same provider.
    const payload = raw as RawCoverage;
    let registry = this.registries.get(map);
    if (!registry) {
      registry = new Map();
      this.registries.set(map, registry);
    }
    const incoming: Record<string, IstanbulFileCoverageData> = {};
    for (const file of payload.full) {
      incoming[file.path] = file;
      if (!file.hash) continue;
      const key = structureKey(file.path, file.hash);
      if (!registry.has(key)) {
        // Native unions replace map containers; keep the original references.
        registry.set(key, {
          layout: layoutFor(file),
          structure: {
            path: file.path,
            hash: file.hash,
            statementMap: file.statementMap,
            fnMap: file.fnMap,
            branchMap: file.branchMap,
          },
        });
      }
    }
    for (const packed of payload.packed) {
      // Known structures only list versions already present in this cycle's registry.
      const structure = registry.get(
        structureKey(packed.path, packed.hash),
      )?.structure;
      if (!structure) {
        throw new Error(
          `Istanbul coverage invariant violated for ${packed.path}: structure not registered`,
        );
      }
      incoming[packed.path] = {
        ...packed,
        ...structure,
      };
    }
    if (payload.deltas) {
      const { keys, counts } = payload.deltas;
      const entries = keys.map((key) => {
        const entry = registry.get(key);
        if (!entry?.layout)
          throw new Error(
            'Istanbul coverage invariant violated: missing counter layout',
          );
        return { structure: entry.structure, layout: entry.layout };
      });
      // JSON transports serialize typed arrays as integer-keyed objects.
      const length = counts.length ?? Object.keys(counts).length;
      if (entries.reduce((n, { layout }) => n + layout.size, 0) !== length)
        throw new Error('Invalid Istanbul counter buffer length');
      let offset = 0;
      for (const { structure, layout } of entries) {
        const { path, hash } = structure;
        const live =
          map.data[path] &&
          (map.fileCoverageFor(path).data as IstanbulFileCoverageData);
        if (live?.hash === hash && !live.bT && !live.all) {
          addCounts(live, layout, counts, offset);
        } else {
          // Native union changed the live structure. Restore the original
          // mapping before letting Istanbul merge by source position.
          const restored = { ...structure, s: {}, f: {}, b: {} };
          addCounts(restored, layout, counts, offset);
          incoming[path] = restored;
        }
        offset += layout.size;
      }
    }
    map.merge(incoming);
  }

  collect(
    _options?: Parameters<RstestCoverageProvider['collect']>[0],
  ): CoverageMap | null {
    if (!this.coverageGlobal.__coverage__) {
      return null;
    }

    try {
      if (!this.coverageMap) {
        this.coverageMap = this.createCoverageMap();
      }
      // Merge current coverage data
      if (this.coverageMap) {
        const files = this.coverageGlobal.__coverage__;
        this.coverageMap.merge(
          this.reuseModules
            ? Object.fromEntries(
                Object.entries(files).map(([path, file]) => [
                  path,
                  snapshot(file),
                ]),
              )
            : files,
        );
      }

      return this.coverageMap;
    } catch (error) {
      // Surface collection failures the same way the v8 provider does: log to
      // stderr and mark the run as failed, so a broken coverage map never
      // passes silently with a zero exit code.
      console.error('Failed to collect coverage data:', error);
      process.exitCode = 1;
      return null;
    }
  }

  async generateReports(coverageMap: CoverageMap): Promise<void> {
    // Workers collect coverage but never need the reporting dependencies.
    const { createContext } = await import('istanbul-lib-report');
    const context = createContext({
      dir: this.options.reportsDirectory,
      coverageMap: await transformCoverage(coverageMap, this.sourcemapUrlCache),
    });
    const reportersList = this.options.reporters;
    for (const reporter of reportersList) {
      if (typeof reporter === 'object' && 'execute' in reporter) {
        reporter.execute(context);
      } else {
        const [reporterName, reporterOptions] = Array.isArray(reporter)
          ? reporter
          : [reporter, {}];
        const report = await this.createReport(reporterName, reporterOptions);
        //NOTE: https://github.com/vitest-dev/vitest/blob/41a111c35b6605dbe8a536a6e03b35e9bc0ce770/packages/coverage-istanbul/src/provider.ts#L145
        report.execute(context);
      }
    }
  }

  private async createReport(
    reporterName: string,
    reporterOptions: Record<string, unknown>,
  ): Promise<ReportBase> {
    const resolvedReporterName = this.resolveReporterName(reporterName);

    if (resolvedReporterName.endsWith('.mjs')) {
      const reporterModule = await import(
        this.toImportSpecifier(resolvedReporterName)
      );
      const Reporter = reporterModule.default as CoverageReporterConstructor;

      return new Reporter(reporterOptions);
    }

    const { default: reports } = await import('istanbul-reports');
    try {
      return reports.create(
        resolvedReporterName as Parameters<typeof reports.create>[0],
        reporterOptions,
      );
    } catch (error) {
      if (!this.isRequireEsmError(error)) {
        throw error;
      }
    }

    const reporterModule = await import(
      this.toImportSpecifier(resolvedReporterName)
    );
    const Reporter = reporterModule.default as CoverageReporterConstructor;

    return new Reporter(reporterOptions);
  }

  private resolveReporterName(reporterName: string): string {
    if (reporterName.startsWith('.')) {
      return resolve(this.root ?? process.cwd(), reporterName);
    }

    return reporterName;
  }

  private toImportSpecifier(reporterName: string): string {
    if (isAbsolute(reporterName)) {
      return pathToFileURL(reporterName).toString();
    }

    return reporterName;
  }

  private isRequireEsmError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
      return false;
    }

    return error.code === 'ERR_REQUIRE_ESM';
  }

  cleanup(): void {
    if (this.reuseModules && this.coverageGlobal.__coverage__) {
      for (const file of Object.values(this.coverageGlobal.__coverage__)) {
        prepareForReuse(file, this.coverageGlobal);
      }
    }
    if ('__coverage__' in this.coverageGlobal) {
      delete this.coverageGlobal.__coverage__;
    }
    this.coverageMap = null;
  }
}
