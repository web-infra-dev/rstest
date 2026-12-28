import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NormalizedCoverageOptions } from '@rstest/core';
import type { CoverageMap } from 'istanbul-lib-coverage';
import istanbulCoverage from 'istanbul-lib-coverage';
import { CoverageProvider } from '../src/provider';
import { createFileCoverage, createRestructuredFileCoverage } from './fixtures';

const createOptions = (
  overrides: Partial<NormalizedCoverageOptions> = {},
): NormalizedCoverageOptions => ({
  enabled: true,
  exclude: [],
  provider: 'istanbul',
  reporters: [],
  reportsDirectory: 'coverage',
  clean: true,
  reportOnFailure: false,
  allowExternal: false,
  ...overrides,
});

describe('coverage-istanbul provider', () => {
  const globalWithCoverage = globalThis as { __coverage__?: unknown };
  const originalCoverage = globalWithCoverage.__coverage__;
  const originalExitCode = process.exitCode;
  const originalError = console.error;

  afterEach(() => {
    globalWithCoverage.__coverage__ = originalCoverage;
    process.exitCode = originalExitCode;
    console.error = originalError;
  });

  it('declares that worker collection does not need decoded asset buffers', () => {
    const provider = new CoverageProvider(createOptions());
    expect(provider.needsCollectAssets).toBe(false);
  });

  it('returns null without touching the exit code when there is no coverage data', () => {
    delete globalWithCoverage.__coverage__;
    const provider = new CoverageProvider(createOptions());

    expect(provider.collect()).toBeNull();
    expect(provider.collectRaw()).toBeNull();
    expect(process.exitCode).toBe(originalExitCode);
  });

  it('reports only new hits from reused modules and leaves earlier payloads intact', () => {
    const options = { global: globalThis, reuseModules: true };
    const shared = createFileCoverage('/project/shared.js');
    shared.bT = { 0: [1, 2] };
    const unused = createFileCoverage('/project/unused.js');
    const first = new CoverageProvider(createOptions());
    first.init(options);
    globalWithCoverage.__coverage__ = {
      [shared.path]: shared,
      [unused.path]: unused,
    };
    const full = first.collectRaw();
    first.cleanup();
    expect(globalWithCoverage.__coverage__).toBeUndefined();

    const second = new CoverageProvider(createOptions());
    second.init(options);
    expect(second.collectRaw()).toEqual({ full: [], packed: [] });
    // SWC holds the original object even after the global map is replaced.
    shared.f[0]!++;
    shared.s[0]!++;
    shared.b[0]![1]!++;
    shared.bT[0]![0]!++;
    const packed = second.collectRaw({
      knownCoverageStructures: [{ path: shared.path, hash: shared.hash! }],
    });
    second.cleanup();

    const third = new CoverageProvider(createOptions());
    third.init(options);
    shared.s[0]!++;
    const collected = third.collect();
    third.cleanup();

    expect(full?.full[0]).toMatchObject({
      s: { 0: 1 },
      f: { 0: 2 },
      b: { 0: [3, 4] },
      bT: { 0: [1, 2] },
    });
    expect(packed).toEqual({
      full: [],
      packed: [
        expect.objectContaining({
          path: shared.path,
          s: { 0: 1 },
          f: { 0: 1 },
          b: { 0: [0, 1] },
          bT: { 0: [1, 0] },
        }),
      ],
    });
    expect(collected?.files()).toEqual([shared.path]);
    expect(collected?.fileCoverageFor(shared.path).toJSON()).toMatchObject({
      s: { 0: 1 },
      f: { 0: 0 },
      b: { 0: [0, 0] },
      bT: { 0: [0, 0] },
    });
  });

  it('shares counters with a newly loaded copy of the same module', () => {
    const provider = new CoverageProvider(createOptions());
    const options = { global: globalThis, reuseModules: true };
    const cached = createFileCoverage('/project/shared.js');
    provider.init(options);
    globalWithCoverage.__coverage__ = { [cached.path]: cached };
    provider.cleanup();

    provider.init(options);
    const reloaded = createFileCoverage(cached.path);
    globalWithCoverage.__coverage__ = { [reloaded.path]: reloaded };
    cached.f[0]!++;
    expect(provider.collectRaw()?.full[0]?.f).toEqual({ 0: 3 });
    provider.cleanup();
  });

  it('batches only file-local hits and preserves wide counts across cleanup', () => {
    const options = { global: globalThis, reuseModules: true };
    const host = new CoverageProvider(createOptions());
    const map = host.createCoverageMap();
    const a = createFileCoverage('/project/a.js');
    const b = createFileCoverage('/project/b.js');
    const first = new CoverageProvider(createOptions());
    first.init(options);
    globalWithCoverage.__coverage__ = { [a.path]: a, [b.path]: b };
    const full = first.collectRaw()!;
    first.cleanup();
    host.mergeRawCoverage(map, structuredClone(full));
    const knownCoverageStructures = host.getKnownCoverageStructures(map);

    const second = new CoverageProvider(createOptions());
    second.init(options);
    b.b[0]![1] = 255;
    a.s[0] = 10;
    const small = second.collectRaw({ knownCoverageStructures })!;
    second.cleanup();
    expect(small.deltas?.counts).toEqual(
      new Uint8Array([0, 0, 0, 255, 10, 0, 0, 0]),
    );

    const third = new CoverageProvider(createOptions());
    third.init(options);
    a.f[0] = 2 ** 32 + 1;
    a.b[0]![0] = 256;
    const wide = third.collectRaw({ knownCoverageStructures })!;
    third.cleanup();
    expect(wide.deltas?.counts).toEqual(
      new Float64Array([0, 2 ** 32 + 1, 256, 0]),
    );

    // Exercise both structured-clone and JSON IPC, with delayed delivery.
    host.mergeRawCoverage(map, structuredClone(wide));
    host.mergeRawCoverage(map, JSON.parse(JSON.stringify(small)));
    expect(map.fileCoverageFor(a.path).toJSON()).toMatchObject({
      s: { 0: 11 },
      f: { 0: 2 ** 32 + 3 },
      b: { 0: [259, 4] },
    });
    expect(map.fileCoverageFor(b.path).toJSON()).toMatchObject({
      s: { 0: 1 },
      f: { 0: 2 },
      b: { 0: [3, 259] },
    });

    // A fresh cycle has no known structures, even in the same worker.
    third.init(options);
    b.s[0]!++;
    expect(third.collectRaw()?.full).toEqual([
      expect.objectContaining({
        path: b.path,
        s: { 0: 1 },
        f: { 0: 0 },
        b: { 0: [0, 0] },
      }),
    ]);
    third.cleanup();
    expect(full.full[1]!.b[0]).toEqual([3, 4]);
    expect(() =>
      host.mergeRawCoverage(host.createCoverageMap(), small),
    ).toThrow(/missing counter layout/);
    expect(() =>
      host.mergeRawCoverage(map, {
        ...small,
        deltas: { ...small.deltas, counts: new Uint8Array(1) },
      }),
    ).toThrow(/buffer length/);
  });

  it('does not carry hits from an aborted file or late callbacks into a rerun', () => {
    const provider = new CoverageProvider(createOptions());
    const options = { global: globalThis, reuseModules: true };
    const shared = createFileCoverage('/project/shared.js');
    provider.init(options);
    globalWithCoverage.__coverage__ = { [shared.path]: shared };
    provider.cleanup();

    provider.init(options);
    shared.b[0]![0] = 13;
    provider.cleanup(); // Failure before collectRaw.
    shared.f[0]!++; // Callback between files.
    expect(globalWithCoverage.__coverage__).toBeUndefined();

    provider.init(options);
    shared.b[0]![1]!++;
    expect(provider.collectRaw()?.full[0]).toMatchObject({
      s: { 0: 0 },
      f: { 0: 0 },
      b: { 0: [0, 1] },
    });
    provider.cleanup();
  });

  it('keeps non-contiguous counters on the packed path', () => {
    const provider = new CoverageProvider(createOptions());
    provider.init({ global: globalThis, reuseModules: true });
    const file = createFileCoverage('/project/sparse.js');
    file.s = { 1: 11, 3: 7 };
    globalWithCoverage.__coverage__ = { [file.path]: file };
    const raw = provider.collectRaw({
      knownCoverageStructures: [{ path: file.path, hash: file.hash! }],
    })!;
    provider.cleanup();
    expect(raw.deltas).toBeUndefined();
    expect(raw.packed[0]!.s).toEqual({ 1: 11, 3: 7 });
  });

  it('folds full then packed JSON payloads like native CoverageMap.merge', () => {
    const provider = new CoverageProvider(createOptions());
    const map = provider.createCoverageMap();
    const oracle = istanbulCoverage.createCoverageMap();
    for (let index = 0; index < 3; index++) {
      const file = createFileCoverage('/project/shared.js');
      file.s[0] = index + 1;
      file.f[0] = index + 2;
      file.b[0]![1] = index * 13;
      file.bT = { 0: [index + 17, index * 7] };
      globalWithCoverage.__coverage__ = { [file.path]: file };
      oracle.merge({ [file.path]: structuredClone(file) });
      const raw = provider.collectRaw({
        knownCoverageStructures: provider.getKnownCoverageStructures(map),
      });
      expect(raw?.full.length).toBe(index === 0 ? 1 : 0);
      expect(raw?.packed.length).toBe(index === 0 ? 0 : 1);
      provider.mergeRawCoverage(map, JSON.parse(JSON.stringify(raw)));
    }
    expect(JSON.stringify(map)).toBe(JSON.stringify(oracle));
  });

  it.for([false, true])(
    'folds counters after another project unions the live entry (reuseModules: %s)',
    (reuseModules) => {
      const provider = new CoverageProvider(createOptions());
      provider.init({ global: globalThis, reuseModules });
      const map = provider.createCoverageMap();
      const oracle = istanbulCoverage.createCoverageMap();
      const path = '/project/shared.js';
      const first = createFileCoverage(path);
      const other = createRestructuredFileCoverage(path, 'other');
      other.s[0] = 7;
      const later = createFileCoverage(path);
      later.s[0] = 11;
      later.f[0] = 13;
      later.b[0] = [17, 19];
      for (const file of [first, other, later]) {
        oracle.merge({ [path]: structuredClone(file) });
      }

      provider.mergeRawCoverage(map, { full: [first], packed: [] });
      const knownCoverageStructures = provider.getKnownCoverageStructures(map);
      provider.mergeRawCoverage(map, { full: [other], packed: [] });
      globalWithCoverage.__coverage__ = { [path]: later };
      const raw = provider.collectRaw({ knownCoverageStructures });
      expect(raw?.full).toEqual([]);
      expect(reuseModules ? raw?.deltas?.keys : raw?.packed).toHaveLength(1);
      provider.mergeRawCoverage(map, raw);

      // Native Istanbul retains a stale hash after union; our accumulator drops it.
      Reflect.deleteProperty(oracle.fileCoverageFor(path).data, 'hash');
      expect(map.toJSON()).toEqual(oracle.toJSON());
      globalWithCoverage.__coverage__ = { [path]: other };
      const otherRaw = provider.collectRaw({
        knownCoverageStructures: provider.getKnownCoverageStructures(map),
      });
      expect(otherRaw?.full).toEqual([]);
      expect(
        reuseModules ? otherRaw?.deltas?.keys : otherRaw?.packed,
      ).toHaveLength(1);
      oracle.merge({ [path]: structuredClone(other) });
      provider.mergeRawCoverage(map, otherRaw);
      expect(map.toJSON()).toEqual(oracle.toJSON());
    },
  );

  it('sends all files full with missing known structures', () => {
    const provider = new CoverageProvider(createOptions());
    const file = createFileCoverage('/project/shared.js');
    globalWithCoverage.__coverage__ = { [file.path]: file };
    expect(provider.collectRaw()).toEqual({ full: [file], packed: [] });
  });

  it('lets older cores fall back to collect by omitting resolveRawCoverage', () => {
    const provider = new CoverageProvider(createOptions());
    expect('resolveRawCoverage' in provider).toBe(false);
  });

  it('marks the run as failed when collection throws (parity with the v8 provider)', () => {
    globalWithCoverage.__coverage__ = {};
    const provider = new CoverageProvider(createOptions());

    // Force the merge step to fail so the catch branch runs.
    provider.createCoverageMap = (): CoverageMap =>
      ({
        merge() {
          throw new Error('boom');
        },
      }) as unknown as CoverageMap;

    let loggedError = false;
    console.error = () => {
      loggedError = true;
    };

    expect(provider.collect()).toBeNull();
    expect(loggedError).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('loads custom coverage reporters from relative config paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rstest-coverage-reporter-'));
    const outputFile = join(root, 'custom-reporter-output.json');

    try {
      writeFileSync(
        join(root, 'custom-coverage-reporter.mjs'),
        `import fs from 'node:fs';

export default class CustomCoverageReporter {
  constructor(options = {}) {
    this.options = options;
  }

  execute() {
    fs.writeFileSync(this.options.outputFile, JSON.stringify({ ok: true }));
  }
}
`,
      );

      const provider = new CoverageProvider(
        createOptions({
          reporters: [['./custom-coverage-reporter.mjs', { outputFile }]],
          reportsDirectory: join(root, 'coverage'),
        }),
        root,
      );

      await provider.generateReports(provider.createCoverageMap());

      expect(existsSync(outputFile)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
