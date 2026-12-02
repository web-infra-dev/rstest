import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Rspack, BrowserName } from '@rstest/core';
import {
  applyRstestWatchIgnored,
  applyWatchInvalidation,
  applyWebMockRspackConfig,
  color,
  CompileFailedError,
  type EntryHashSnapshot,
  excludeVirtualSetupFromCoverage,
  getSetupFiles,
  getTestEntries,
  initModifyRstestConfigHooks,
  type InternalContext,
  type InternalProjectContext,
  isDebug,
  logger,
  loadCoverageProvider,
  materializeVirtualSetupFiles,
  pluginMockRuntime,
  projectRuntimeConfig,
  resolveBrowserInstances,
  resolveProjectBuildCache,
  resolveShardedEntries,
  RSTEST_ENV_SYMBOL_KEY,
  rsbuild,
  serializableConfig,
  type WatchInvalidationState,
} from '@rstest/core/internal/browser';
import openEditor from 'open-editor';
import { dirname, join, normalize, relative, resolve } from 'pathe';
import picomatch from 'picomatch';
import sirv from 'sirv';
import { WebSocketServer } from 'ws';
import { validateBrowserConfig } from './configValidation';
import type { ContainerRpcHub } from './containerRpc';
import type { HeadedRunRegistry } from './headedRunRegistry';
import { createDeferredPromise } from './hostPayloads';
import {
  type BrowserDispatchHandler,
  type BrowserHostConfig,
  type BrowserProjectRuntime,
  type BrowserViewport,
  RSTEST_BROWSER_CACHE_CLEANERS_KEY,
  RSTEST_TOKEN_HEADER,
  type TestFileInfo,
} from './protocol';
import type {
  BrowserProvider,
  BrowserProviderBrowser,
  BrowserProviderContext,
  BrowserProviderPage,
} from './providers';
import { getBrowserProviderImplementation } from './providers';
import { getHeadlessConcurrency } from './concurrency';
import { encodeOpaqueValue } from './launchKey';
import { createLaunchPool, type LaunchPool } from './launchPool';
import { BrowserSecurityError, resolveContainedPath } from './pathContainment';
import { resolveBrowserViewportPreset } from './viewportPresets';
import { collectWatchTestFiles } from './watchRerunPlanner';

const { createRsbuild, rspack } = rsbuild;
type RsbuildInstance = rsbuild.RsbuildInstance;
type RsbuildEnvironmentConfig = rsbuild.EnvironmentConfig &
  Pick<rsbuild.RsbuildConfig, 'root'>;

const __dirname = dirname(fileURLToPath(import.meta.url));
const OPTIONS_PLACEHOLDER = '__RSTEST_OPTIONS_PLACEHOLDER__';

export const serializeForInlineScript = (value: unknown): string => {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
};

// ============================================================================
// Type Definitions

type BrowserProjectEntries = {
  project: InternalProjectContext;
  setupFiles: string[];
  virtualModules: Record<string, string>;
  testFiles: string[];
};

class RstestBrowserRuntimePlugin {
  constructor(private readonly browserRuntimeDir: string) {}

  apply(compiler: Rspack.Compiler) {
    const { RuntimeModule } = compiler.webpack;
    class BrowserRuntimeModule extends RuntimeModule {
      constructor() {
        super('rstest_browser_runtime');
      }

      override generate() {
        return `
var __rstest_browser_test_entry_ids__ = Object.create(null);

__webpack_require__.rstest_register_browser_test_entry = (path, id) => {
  __rstest_browser_test_entry_ids__[path] = id;
};

function __rstest_clean_browser_test_entry__(testEntryPath) {
  var testEntryId = __rstest_browser_test_entry_ids__[testEntryPath];
  if (testEntryId !== undefined) {
    delete __webpack_module_cache__[testEntryId];
  }
}

(globalThis[${JSON.stringify(RSTEST_BROWSER_CACHE_CLEANERS_KEY)}] ??= new Set()).add(__rstest_clean_browser_test_entry__);
`;
      }
    }

    compiler.hooks.thisCompilation.tap(
      'RstestBrowserRuntimePlugin',
      (compilation) => {
        compilation.hooks.additionalTreeRuntimeRequirements.tap(
          'RstestAddBrowserRuntimePlugin',
          (chunk) => {
            compilation.addRuntimeModule(chunk, new BrowserRuntimeModule());
          },
        );
      },
    );

    compiler.hooks.afterPlugins.tap('RstestBrowserSourceMapRule', () => {
      compiler.options.module.rules.unshift({
        test: /\.js$/,
        include: this.browserRuntimeDir,
        extractSourceMap: true,
      });

      if (isDebug()) {
        logger.log(
          `[rstest:browser] extractSourceMap rule added for: ${this.browserRuntimeDir}`,
        );
      }
    });
  }
}

export type BrowserProviderProject = {
  name: string;
  rootPath: string;
  provider: BrowserProvider;
};

export type BrowserProjectServer = {
  projectName: string;
  environmentName: string;
  rsbuildInstance: RsbuildInstance;
  close: () => Promise<void>;
  host: string;
  port: number;
  allowedOrigins: ReadonlySet<string>;
  permissions: {
    allowWrite: boolean;
    allowExec: boolean;
  };
  manifestPath: string;
};

/**
 * Per-container headed watch state. Lives on `BrowserWatchState` keyed by
 * `containerId` so controller re-entry reuses each headed window's page,
 * context, open run registry, and monotonic file-set version independently.
 */
type HeadedContainerState = {
  runs: HeadedRunRegistry;
  fileSetVersion: number;
  page?: BrowserProviderPage;
  context?: BrowserProviderContext;
};

// Watch diff/rerun state. Lives on the BrowserRuntime (one per set of
// per-project compilers, surviving controller re-entry that reuses the
// runtime) instead of module scope, so its lifetime always matches the
// compilers whose baselines it holds.
type BrowserWatchState = {
  lastTestFiles: TestFileInfo[];
  hooksEnabled: boolean;
  /**
   * The rerun trigger of the CURRENT controller entry. The watch plugins below
   * live as long as the compilers (one runtime, many controller entries after
   * config-change restarts), so they must not capture any one entry's trigger:
   * a closure bound at runtime creation would keep driving the first entry's
   * dead scheduler forever, and watch would silently stop rerunning.
   */
  triggerRerun?: () => Promise<void>;
  /**
   * Report a compile failure that happened while the session was live, bound
   * per controller entry for the same reason `triggerRerun` is. A failed
   * compile fires no `done` hook, so it reaches core only through this.
   */
  signalFatalCompile?: (error: Error) => void;
  /**
   * Persistent per-container state (page, context, run registry, file-set
   * version), keyed by `containerId`. Surviving controller re-entry here keeps
   * each headed window's open runs and monotonic version space intact across
   * config restarts.
   */
  headedContainers: Map<string, HeadedContainerState>;
  // Diff baselines keyed per project: sibling projects have isolated
  // compilers, so a shared flat baseline would let one project's compile
  // clobber another's (missed reruns) and collide on compiler-local chunk
  // keys.
  invalidation: Map<string, WatchInvalidationState>;
  // Affected files accumulated per project until a rerun drains them, so a
  // compile finishing while another project's rerun is being planned cannot
  // drop pending work.
  pendingAffectedTestFiles: Map<string, Set<string>>;
  // Test files a file-set update retired, held until the next cycle's outcome
  // carries them: core prunes reporter state from the outcome, not from here.
  pendingDeletedTestFiles: TestFileInfo[];
  removeFailureScreenshots?: (testFiles: TestFileInfo[]) => void;
  awaitFailureScreenshotCleanups?: () => Promise<void>;
  // Per-project compile start times and the accumulated compile duration of
  // the pending rerun, so the rerun's finalize reports the real buildTime.
  compileStartTimes: Map<string, number>;
  pendingBuildTimeMs: number;
};

const createBrowserWatchState = (): BrowserWatchState => ({
  lastTestFiles: [],
  hooksEnabled: false,
  headedContainers: new Map(),
  invalidation: new Map(),
  pendingAffectedTestFiles: new Map(),
  pendingDeletedTestFiles: [],
  compileStartTimes: new Map(),
  pendingBuildTimeMs: 0,
});

export const drainPendingDeletedTestPaths = (
  watchState: BrowserWatchState,
): string[] => [
  ...new Set(
    watchState.pendingDeletedTestFiles.splice(0).map((file) => file.testPath),
  ),
];

export const drainPendingBuildTime = (
  watchState: BrowserWatchState,
): number => {
  const buildTime = watchState.pendingBuildTimeMs;
  watchState.pendingBuildTimeMs = 0;
  return buildTime;
};

export const drainPendingAffectedTestFiles = (
  watchState: BrowserWatchState,
): string[] => {
  const affected = new Set<string>();
  for (const files of watchState.pendingAffectedTestFiles.values()) {
    for (const file of files) {
      affected.add(file);
    }
  }
  watchState.pendingAffectedTestFiles.clear();
  return Array.from(affected);
};

export type BrowserRuntime = {
  // Per-project servers, keyed by project name.
  projectServers: Map<string, BrowserProjectServer>;
  // The server that hosts the container UI HTML (headed mode). The WebSocket
  // server below is shared and reachable from any origin.
  containerServer: BrowserProjectServer;
  /**
   * The resolved launch plan, one spec per launch key; `launchSpecs[0]` is the
   * default launch for callers that do not target a specific row.
   */
  launchSpecs: BrowserLaunchSpec[];
  /**
   * Owner of every browser process. Browsers launch on demand through the pool
   * (rows lease theirs by `launchKey`) and at most `pool.maxWorkers` headless
   * ones are open at once.
   */
  launchPool: LaunchPool;
  wsPort?: number;
  wsToken?: string;
  tempDir: string;
  setContainerOptions: (
    options: BrowserHostConfig,
    containerId?: string,
  ) => void;
  // Reserved extension seam for host-side dispatch capabilities.
  dispatchHandlers: Map<string, BrowserDispatchHandler>;
  wss?: WebSocketServer;
  rpcHub?: ContainerRpcHub;
  projectEntries: BrowserProjectEntries[];
  watchState: BrowserWatchState;
};

export const resolveViewport = (
  viewport: BrowserViewport | undefined,
): { width: number; height: number } | null => {
  if (!viewport) {
    return null;
  }

  if (typeof viewport === 'string') {
    return resolveBrowserViewportPreset(viewport);
  }

  if (
    typeof viewport.width === 'number' &&
    Number.isFinite(viewport.width) &&
    viewport.width > 0 &&
    typeof viewport.height === 'number' &&
    Number.isFinite(viewport.height) &&
    viewport.height > 0
  ) {
    return {
      width: viewport.width,
      height: viewport.height,
    };
  }

  return null;
};

const applyDefaultWatchOptions = (
  rspackConfig: Rspack.Configuration,
  isWatchMode: boolean,
  config: InternalContext['normalizedConfig'],
  projectRoot: string,
) => {
  rspackConfig.watchOptions ??= {};

  if (!isWatchMode) {
    rspackConfig.watchOptions.ignored = '**/**';
    return;
  }

  applyRstestWatchIgnored(rspackConfig, config, [
    ...(rspackConfig.output?.path ? [rspackConfig.output.path] : []),
    resolve(projectRoot, '.rstest/screenshots/**'),
  ]);
};

type LazyCompilationModule = {
  nameForCondition?: () => string | null | undefined;
};

type BrowserLazyCompilationConfig = {
  imports: true;
  entries: false;
  test?: (module: LazyCompilationModule) => boolean;
};

const createBrowserLazyCompilationConfig = (
  setupFiles: string[],
): BrowserLazyCompilationConfig => {
  const eagerSetupFiles = new Set(
    setupFiles.map((filePath) => normalize(filePath)),
  );

  if (eagerSetupFiles.size === 0) {
    return {
      imports: true,
      entries: false,
    };
  }

  return {
    imports: true,
    entries: false,
    test(module: LazyCompilationModule) {
      const filePath = module.nameForCondition?.();
      return !filePath || !eagerSetupFiles.has(normalize(filePath));
    },
  };
};

/**
 * HMR — and the lazyCompilation transport it carries — is wired only for headed
 * watch, the sole path that reuses a persistent page and applies module updates
 * in place. Headless always loads each test file in a fresh page (pulling the
 * latest incrementally-built chunks over HTTP), and one-shot runs never rerun,
 * so pushing HMR updates there is dead weight that only races factory
 * registration for chunk-split node_modules (rspack#11922) and lets
 * lazyCompilation's accept-chain walk abort the next spec when no boundary
 * exists (#1472). Disabling HMR does not make watch rebuilds any less
 * incremental — HMR is only the client push transport.
 *
 * The gate reads the project's resolved instances, not the project-level
 * `headless`: an instance can override it, and a project with any headless
 * instance must not get HMR so headless pages never receive HMR pushes;
 * headed iframes in a mixed project still reload via host watch reruns.
 */
export const shouldEnableBrowserHmr = (
  isWatchMode: boolean,
  project: Pick<InternalProjectContext, 'name' | 'normalizedConfig'>,
): boolean =>
  isWatchMode &&
  resolveBrowserInstances(project).every((instance) => !instance.headless);

const createBrowserRsbuildDevConfig = (
  enableHmr: boolean,
): {
  writeToDisk: boolean;
  hmr: boolean;
  liveReload: boolean;
  client: {
    logLevel: 'error';
  };
} => {
  return {
    writeToDisk: isDebug(),
    // `enableHmr` is gated to headed watch by `shouldEnableBrowserHmr` — the one
    // path that reuses a page. See that helper for why fresh-page runs (headless,
    // or any one-shot) must not receive HMR pushes.
    hmr: enableHmr,
    liveReload: enableHmr,
    client: {
      logLevel: 'error' as const,
    },
  };
};

/**
 * Convert a single glob pattern to RegExp using picomatch
 * Based on Storybook's implementation
 */
const globToRegexp = (glob: string): RegExp => {
  const regex = picomatch.makeRe(glob, {
    fastpaths: false,
    noglobstar: false,
    bash: false,
    dot: true,
  });

  if (!regex) {
    throw new Error(`Invalid glob pattern: ${glob}`);
  }

  // picomatch generates regex starting with ^
  // For patterns starting with ./, we need special handling
  if (!glob.startsWith('./')) {
    return regex;
  }

  // makeRe is sort of funny. If you pass it a directory starting with `./` it
  // creates a matcher that expects files with no prefix (e.g. `src/file.js`)
  // but if you pass it a directory that starts with `../` it expects files that
  // start with `../`. Let's make it consistent.
  // Globs starting `**` need special treatment due to the regex they produce
  return new RegExp(
    [
      '^\\.',
      glob.startsWith('./**') ? '' : '[\\\\/]',
      regex.source.substring(1),
    ].join(''),
  );
};

/**
 * Convert rstest include glob patterns to RegExp for import.meta.webpackContext
 * Uses picomatch for robust glob-to-regexp conversion
 */
const globPatternsToRegExp = (patterns: string[]): RegExp => {
  const regexParts = patterns.map((pattern) => {
    const regex = globToRegexp(pattern);
    // Remove ^ anchor and $ anchor to allow combining patterns
    let source = regex.source;
    if (source.startsWith('^')) {
      source = source.substring(1);
    }
    if (source.endsWith('$')) {
      source = source.substring(0, source.length - 1);
    }
    return source;
  });

  return new RegExp(`(?:${regexParts.join('|')})$`);
};

const REGEXP_SPECIAL_CHARACTERS = /[|\\{}()[\]^$+*?.]/g;
const PATH_SEPARATOR_SOURCE = String.raw`[\\/]`;
const WINDOWS_ABSOLUTE_PATH_SOURCE = String.raw`[A-Za-z]:[\\/]`;

const escapeRegExp = (value: string): string =>
  value.replace(REGEXP_SPECIAL_CHARACTERS, '\\$&');

const normalizePathForRegExp = (value: string): string =>
  normalize(value).replaceAll('\\', '/');

const normalizeExcludePatternForRegExp = (value: string): string =>
  value.startsWith('./')
    ? `./${normalizePathForRegExp(value.substring(2))}`
    : normalizePathForRegExp(value);

const isAbsolutePatternForRegExp = (value: string): boolean =>
  value.startsWith('/') || /^[A-Za-z]:\//.test(value);

const isEscapedRegExpCharacter = (source: string, index: number): boolean => {
  let backslashCount = 0;
  for (
    let current = index - 1;
    current >= 0 && source[current] === '\\';
    current--
  ) {
    backslashCount++;
  }
  return backslashCount % 2 === 1;
};

const replacePathSeparatorsInRegExpSource = (source: string): string => {
  let result = '';
  let inCharacterClass = false;

  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    const isEscaped = isEscapedRegExpCharacter(source, index);

    if (character === '[' && !isEscaped) {
      inCharacterClass = true;
    }

    if (!inCharacterClass && character === '\\' && source[index + 1] === '/') {
      result += PATH_SEPARATOR_SOURCE;
      index++;
      continue;
    }

    result += character;

    if (character === ']' && !isEscaped) {
      inCharacterClass = false;
    }
  }

  return result;
};

type BrowserContextExcludeSource = {
  relative: string;
  absolute: string;
  isAbsolute: boolean;
};

const createRelativeContextExcludeSource = (
  source: string,
  normalizedPattern: string,
): string => {
  if (normalizedPattern.startsWith('./')) {
    return source;
  }

  return normalizedPattern.startsWith('**/')
    ? `(?:(?:${source})|\\.(?:${source}))`
    : `(?:(?:${source})|\\.${PATH_SEPARATOR_SOURCE}(?:${source}))`;
};

const createProjectAbsoluteExcludeSource = (
  source: string,
  normalizedPattern: string,
): string =>
  normalizedPattern.startsWith('./') || normalizedPattern.startsWith('**/')
    ? source
    : `${PATH_SEPARATOR_SOURCE}(?:${source})`;

/**
 * Convert exclude patterns to a RegExp for import.meta.webpackContext's exclude option
 * This is used at compile time to filter out files during bundling
 *
 * Example:
 *   Input: ['**\/node_modules\/**', '**\/dist\/**']
 *   Output: a regexp matching node_modules or dist path segments.
 */
const excludePatternsToRegExpSources = (
  patterns: string[],
): BrowserContextExcludeSource[] | null => {
  const sources = patterns.map((pattern) => {
    const normalizedPattern = normalizeExcludePatternForRegExp(pattern);
    const regex = globToRegexp(normalizedPattern);
    let source = regex.source;
    if (source.startsWith('^')) {
      source = source.substring(1);
    }
    if (source.endsWith('$')) {
      source = source.substring(0, source.length - 1);
    }

    source = replacePathSeparatorsInRegExpSource(source);
    const isAbsolute = isAbsolutePatternForRegExp(normalizedPattern);
    const absolute = normalizedPattern.startsWith('./')
      ? source.substring(2)
      : source;

    return {
      relative: isAbsolute
        ? source
        : createRelativeContextExcludeSource(source, normalizedPattern),
      absolute: isAbsolute
        ? absolute
        : createProjectAbsoluteExcludeSource(absolute, normalizedPattern),
      isAbsolute,
    };
  });

  if (sources.length === 0) {
    return null;
  }

  return sources;
};

export const createBrowserContextExcludeRegExp = (
  patterns: string[],
  projectRoot: string,
): RegExp | null => {
  const excludeSources = excludePatternsToRegExpSources(patterns);
  if (!excludeSources) {
    return null;
  }

  const normalizedProjectRoot = normalizePathForRegExp(projectRoot).replace(
    /[\\/]$/,
    '',
  );
  const projectRootSource = normalizedProjectRoot
    .split('/')
    .map(escapeRegExp)
    .join(PATH_SEPARATOR_SOURCE);
  const relativeExcludeSources = excludeSources.filter(
    (source) => !source.isAbsolute,
  );
  const absoluteExcludeSources = excludeSources.filter(
    (source) => source.isAbsolute,
  );
  const sourceBranches: string[] = [];

  if (relativeExcludeSources.length > 0) {
    const relativePatternSource = `(?:${relativeExcludeSources
      .map((source) => source.relative)
      .join('|')})`;
    const absolutePatternSource = `(?:${relativeExcludeSources
      .map((source) => source.absolute)
      .join('|')})`;
    const relativeSource = `(?:${relativePatternSource})`;
    const absoluteSource = normalizedProjectRoot
      ? `${projectRootSource}(?=${PATH_SEPARATOR_SOURCE})(?:${absolutePatternSource})`
      : `(?:${absolutePatternSource})`;

    sourceBranches.push(
      `(?!${WINDOWS_ABSOLUTE_PATH_SOURCE}|${PATH_SEPARATOR_SOURCE})${relativeSource}`,
      absoluteSource,
    );
  }

  if (absoluteExcludeSources.length > 0) {
    sourceBranches.push(
      `(?:${absoluteExcludeSources
        .map((source) => source.relative)
        .join('|')})`,
    );
  }

  return new RegExp(`^(?:${sourceBranches.join('|')})$`);
};

type StatsModule = {
  nameForCondition?: string;
  children?: StatsModule[];
};

type StatsChunk = {
  id?: string | number;
  names?: string[];
  hash?: string;
  files?: string[];
  modules?: StatsModule[];
};

/**
 * Find test file path from chunk modules by matching against known entry files.
 */
const findTestFileInModules = (
  modules: StatsModule[] | undefined,
  entryTestFiles: Set<string>,
): string | null => {
  if (!modules) return null;

  for (const m of modules) {
    if (m.nameForCondition) {
      const normalizedPath = normalize(m.nameForCondition);
      if (entryTestFiles.has(normalizedPath)) {
        return normalizedPath;
      }
    }
    if (m.children) {
      const found = findTestFileInModules(m.children, entryTestFiles);
      if (found) return found;
    }
  }
  return null;
};

/**
 * Get a stable identifier for a chunk.
 * Prefers chunk.id or chunk.names[0] over file paths for stability.
 */
const getChunkKey = (chunk: StatsChunk): string | null => {
  if (chunk.id != null) {
    return String(chunk.id);
  }
  if (chunk.names && chunk.names.length > 0) {
    return chunk.names[0]!;
  }
  if (chunk.files && chunk.files.length > 0) {
    return chunk.files[0]!;
  }
  return null;
};

/**
 * Fold one project compile's chunks into per-entry hash snapshots and apply
 * the shared watch-invalidation policy against that project's baseline.
 * Chunks are attributed to a test/setup file by scanning their modules; the
 * chunk.id/names key is only the hash-record key, never a cross-project one.
 */
const getAffectedTestFiles = ({
  chunks,
  entryTestFiles,
  setupFiles,
  state,
}: {
  chunks: StatsChunk[] | undefined;
  entryTestFiles: Set<string>;
  setupFiles: Set<string>;
  state: WatchInvalidationState;
}): string[] => {
  const entryHashes: EntryHashSnapshot = new Map();
  const setupHashes: EntryHashSnapshot = new Map();

  const recordChunk = (
    snapshot: EntryHashSnapshot,
    entryPath: string,
    chunkKey: string,
    hash: string,
  ) => {
    const record = snapshot.get(entryPath) ?? {};
    record[chunkKey] = hash;
    snapshot.set(entryPath, record);
  };

  for (const chunk of chunks || []) {
    if (!chunk.hash) continue;

    const chunkKey = getChunkKey(chunk);
    if (!chunkKey) continue;

    const testFile = findTestFileInModules(chunk.modules, entryTestFiles);
    if (testFile) {
      recordChunk(entryHashes, testFile, chunkKey, chunk.hash);
      continue;
    }

    const setupFile = findTestFileInModules(chunk.modules, setupFiles);
    if (setupFile) {
      recordChunk(setupHashes, setupFile, chunkKey, chunk.hash);
    }
  }

  // Headed watch compiles chunks on demand (lazyCompilation), so an entry's
  // first appearance in stats means "just loaded", not "just added": its first
  // sighting establishes the baseline instead of marking a change. Genuinely
  // new and deleted test files are owned by `planWatchRerun`'s file-set diff.
  const seedFirstSeen = (
    baseline: EntryHashSnapshot | undefined,
    current: EntryHashSnapshot,
  ) => {
    if (!baseline) return;
    for (const [entryPath, record] of current) {
      if (!baseline.has(entryPath)) {
        baseline.set(entryPath, record);
      }
    }
  };
  seedFirstSeen(state.entryHashes, entryHashes);
  seedFirstSeen(state.setupHashes, setupHashes);

  const outcome = applyWatchInvalidation(state, { entryHashes, setupHashes });

  if (outcome.rerunAll) {
    logger.debug(
      '[Watch] Setup file changed, re-running all test files of the project',
    );
    return Array.from(entryTestFiles);
  }

  for (const affected of outcome.affectedPaths) {
    logger.debug(`[Watch] Chunk hash changed for test: ${affected}`);
  }

  return outcome.affectedPaths;
};

export const getBrowserProjects = (
  context: InternalContext,
): InternalProjectContext[] =>
  context.projects.filter(
    (project) => project.normalizedConfig.browser.enabled,
  );

const getBrowserRsbuildEnvironmentConfig = (
  project: InternalProjectContext,
): RsbuildEnvironmentConfig => ({
  plugins: project.normalizedConfig.plugins,
  root: project.rootPath,
});

// Max testTimeout across browser projects, used for provider assertion fallback
// and browser server fetch timeout.

/**
 * One Playwright launch: every `(project, browser)` row whose (provider,
 * browserName, headless, launch options) match shares the same browser process.
 * `providerOptions` is the resolved per-entry value, so two projects disagreeing
 * about `providerOptions.launch` simply get two launches.
 */
export type BrowserLaunchSpec = {
  provider: BrowserProvider;
  browserName: BrowserName;
  headless: boolean;
  providerOptions: Record<string, unknown>;
  /** Computed once here so a row and its launch cannot drift apart. */
  key: string;
};

export const browserLaunchKey = ({
  provider,
  browserName,
  headless,
  providerOptions,
}: Omit<BrowserLaunchSpec, 'key'>): string =>
  // `providerOptions.launch` is opaque (may hold functions, class instances,
  // cycles), so it is encoded structurally rather than JSON-serialized.
  `${JSON.stringify([provider, browserName, headless])}|${encodeOpaqueValue(
    providerOptions.launch ?? null,
  )}`;

/**
 * One `(project, browser)` row per configured browser entry — the shared run
 * and list projection, and the single derivation of the launch plan:
 * `forceHeadless` is applied once here (`headless` on both rows and specs),
 * each row's `launchKey` and its spec share one derivation, and the specs
 * dedupe by key. A row can therefore never name a launch key the plan does not
 * contain.
 */
export const buildBrowserRuntimeRows = (
  browserProjects: InternalProjectContext[],
  options: {
    /** The post-globalSetup change-set (run) or `RunOptions.env` (list). */
    envOverlay?: Record<string, string | undefined>;
    forceHeadless?: boolean;
  } = {},
): { rows: BrowserProjectRuntime[]; launchSpecs: BrowserLaunchSpec[] } => {
  const rows: BrowserProjectRuntime[] = [];
  // Rows sharing a launch key reuse one launch.
  const specsByKey = new Map<string, BrowserLaunchSpec>();
  if (browserProjects.length === 0) {
    throw new Error('No browser-enabled projects found.');
  }
  for (const project of browserProjects) {
    const { browser, setupFiles } = project.normalizedConfig;
    // Per-project and browser-agnostic: every row of a project shares the
    // projection so one Map entry backs all its rows.
    const runtimeConfig = serializableConfig(
      projectRuntimeConfig(project, {
        envMode: 'static',
        envOverlay: options.envOverlay,
      }),
    );
    for (const entry of resolveBrowserInstances(project)) {
      const headless = options.forceHeadless ?? entry.headless;
      const identity = {
        provider: browser.provider,
        browserName: entry.browserName,
        headless,
        providerOptions: entry.providerOptions,
      };
      const spec = { ...identity, key: browserLaunchKey(identity) };
      if (!specsByKey.has(spec.key)) {
        specsByKey.set(spec.key, spec);
      }
      rows.push({
        name: project.name,
        browserName: entry.browserName,
        instanceName: entry.name,
        headless,
        environmentName: project.environmentName,
        projectRoot: normalize(project.rootPath),
        hasSetupFiles: (setupFiles?.length ?? 0) > 0,
        screenshotFailures: entry.screenshotFailures,
        viewport: entry.viewport,
        expect: entry.expect,
        providerOptions: entry.providerOptions,
        runtimeConfig,
        launchKey: spec.key,
      });
    }
  }
  return { rows, launchSpecs: [...specsByKey.values()] };
};

export const collectProjectEntries = async (
  context: InternalContext,
  // The explicit browser-project subset the executor was constructed with. Falls
  // back to re-deriving from `context` for internal callers (e.g. the watch
  // plugin) that do not carry the plan's project list.
  browserProjects: InternalProjectContext[] = getBrowserProjects(context),
  options?: { applyFileFilters?: boolean },
): Promise<BrowserProjectEntries[]> => {
  const fileFilters =
    options?.applyFileFilters === false ? undefined : context.fileFilters;
  return Promise.all(
    browserProjects.map(async (project) => {
      const {
        normalizedConfig: { include, exclude, includeSource, setupFiles },
      } = project;

      const tests = await getTestEntries({
        include,
        exclude: exclude.patterns,
        includeSource,
        rootPath: context.rootPath,
        projectRoot: project.rootPath,
        fileFilters,
      });

      const setup = materializeVirtualSetupFiles(
        getSetupFiles(setupFiles, project.rootPath),
        project.rootPath,
      );
      const materializedSetupFiles = Object.values(setup.setupFiles);
      excludeVirtualSetupFromCoverage(
        context.normalizedConfig.coverage,
        setup.virtualModules,
      );
      excludeVirtualSetupFromCoverage(
        project.normalizedConfig.coverage,
        setup.virtualModules,
      );

      return {
        project,
        setupFiles: materializedSetupFiles,
        virtualModules: setup.virtualModules,
        testFiles: Object.values(tests),
      };
    }),
  );
};

const resolveBrowserDistFile = (relativePath: string): string => {
  const candidates = [
    resolve(__dirname, relativePath),
    resolve(__dirname, '../dist', relativePath),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(`Unable to resolve browser dist file: ${relativePath}`);
};

export const resolveContainerDist = (): string => {
  // When running from built dist: browser-container is in the same dist folder
  const distPath = resolve(__dirname, 'browser-container');
  if (existsSync(distPath)) {
    return distPath;
  }

  throw new Error(
    `Browser container build not found at ${distPath}. Please run "pnpm --filter @rstest/browser build".`,
  );
};

// ============================================================================
// Manifest Generation
// ============================================================================

/**
 * Format environment name to a valid JavaScript identifier.
 * Replaces non-alphanumeric characters with underscores.
 */
const toSafeVarName = (name: string): string => {
  return name.replace(/[^a-zA-Z0-9_]/g, '_');
};

// Host-side mirror of the browser runtime's `toContextKey` (client/runner.ts):
// `./<path-relative-to-project-root>` with forward slashes. The runtime derives
// the same key from the target test file, so the non-watch import map below must
// key by the identical form for `loadTest(key)` to resolve.
export const toContextKey = (
  filePath: string,
  projectRootPosix: string,
): string => {
  const posixPath = normalize(filePath);
  // Only strip the root at a path boundary: a bare `startsWith` would mangle a
  // sibling like `/repo/pkg-extra/a.test.ts` under root `/repo/pkg`.
  const withinRoot =
    posixPath === projectRootPosix ||
    posixPath.startsWith(`${projectRootPosix}/`);
  if (!withinRoot) {
    // Test file outside the project root: use the absolute path as the key so
    // the runtime `toAbsolutePath` can round-trip it. A `./`-prefixed relative
    // key would be re-rooted under projectRoot and point at a nonexistent file.
    return posixPath;
  }
  const rel = posixPath.slice(projectRootPosix.length);
  return rel.startsWith('/') ? `.${rel}` : `./${rel}`;
};

const generateManifestModule = ({
  manifestPath,
  entries,
  isWatchMode,
}: {
  manifestPath: string;
  entries: Array<
    Pick<BrowserProjectEntries, 'project' | 'setupFiles' | 'testFiles'>
  >;
  isWatchMode: boolean;
}): string => {
  const manifestDirPosix = normalize(dirname(manifestPath));

  const toRelativeImport = (filePath: string): string => {
    const posixPath = normalize(filePath);
    let relativePath = relative(manifestDirPosix, posixPath);
    if (!relativePath.startsWith('.')) {
      relativePath = `./${relativePath}`;
    }
    return relativePath;
  };

  const lines: string[] = [];

  // 1. Export all projects configuration
  lines.push('// All projects configuration');
  lines.push('export const projects = [');
  for (const { project } of entries) {
    lines.push('  {');
    lines.push(`    name: ${JSON.stringify(project.name)},`);
    lines.push(
      `    environmentName: ${JSON.stringify(project.environmentName)},`,
    );
    lines.push(
      `    projectRoot: ${JSON.stringify(normalize(project.rootPath))},`,
    );
    lines.push('  },');
  }
  lines.push('];');
  lines.push('');

  // 2. Setup loaders for each project
  lines.push('// Setup loaders for each project');
  lines.push('export const projectSetupLoaders = {');
  for (const { project, setupFiles } of entries) {
    lines.push(`  ${JSON.stringify(project.name)}: [`);
    for (const filePath of setupFiles) {
      const relativePath = toRelativeImport(filePath);
      lines.push(`    () => import(${JSON.stringify(relativePath)}),`);
    }
    lines.push('  ],');
  }
  lines.push('};');
  lines.push('');

  // 3. Test context for each project. Both branches expose the same shape as a
  // webpackContext (callable by key, plus `keys()`), consumed in section 4.
  lines.push('// Test context for each project');
  for (const { project, testFiles } of entries) {
    const varName = `context_${toSafeVarName(project.environmentName)}`;
    const projectRootPosix = normalize(project.rootPath);

    if (isWatchMode) {
      // Watch mode keeps the include-glob context so newly added files are
      // picked up on rebuild via `keys()` without regenerating the manifest.
      // `mode: 'lazy'` is plain code-splitting (async chunks over HTTP), so it
      // works with or without lazyCompilation; headed watch additionally layers
      // lazyCompilation on top to keep the initial build cheap.
      const includeRegExp = globPatternsToRegExp(
        project.normalizedConfig.include,
      );
      const excludeRegExp = createBrowserContextExcludeRegExp(
        project.normalizedConfig.exclude.patterns,
        projectRootPosix,
      );
      const { includeSource } = project.normalizedConfig;
      const emitContext = (contextVarName: string, regExp: RegExp): void => {
        lines.push(
          `const ${contextVarName} = import.meta.webpackContext(${JSON.stringify(projectRootPosix)}, {`,
        );
        lines.push('  recursive: true,');
        lines.push(`  regExp: ${regExp.toString()},`);
        if (excludeRegExp) {
          lines.push(`  exclude: ${excludeRegExp.toString()},`);
        }
        lines.push("  mode: 'lazy',");
        lines.push('});');
      };

      if (includeSource.length === 0) {
        emitContext(varName, includeRegExp);
      } else {
        // In-source test files (`includeSource`) carry an
        // `if (import.meta.rstest)` block. The include context can't see them,
        // so a second context over the `includeSource` globs backs
        // host-scheduled loads, while `keys()` only unions the entry-probed
        // in-source files (the probe does not apply inside the bundle, so raw
        // source-context keys would execute never-probed files and fail with
        // "No test suites found"). The probed list can go stale until a
        // manifest refresh; scheduled-by-path loading never does.
        emitContext(`${varName}_include`, includeRegExp);
        emitContext(`${varName}_source`, globPatternsToRegExp(includeSource));
        const probedKeys = testFiles.map((filePath) =>
          toContextKey(filePath, projectRootPosix),
        );
        lines.push(`const ${varName}_probed = ${JSON.stringify(probedKeys)};`);
        lines.push(
          `const ${varName}_includeKeys = new Set(${varName}_include.keys());`,
        );
        lines.push(`const ${varName} = Object.assign(`);
        lines.push(
          `  (key) => ${varName}_includeKeys.has(key) ? ${varName}_include(key) : ${varName}_source(key),`,
        );
        lines.push('  {');
        lines.push(
          `    keys: () => Array.from(new Set([...${varName}_includeKeys, ...${varName}_probed])),`,
        );
        lines.push('  },');
        lines.push(');');
      }
    } else {
      // One-shot runs: the file set is fixed and already filtered, so emit an
      // explicit lazy-import map (one chunk per literal `import()`, like the
      // setup loaders above). The eager, non-lazyCompilation build then compiles
      // only the run set instead of every included test file.
      lines.push(`const ${varName}_modules = {`);
      for (const filePath of testFiles) {
        const key = toContextKey(filePath, projectRootPosix);
        const importPath = toRelativeImport(filePath);
        lines.push(
          `  ${JSON.stringify(key)}: () => import(${JSON.stringify(importPath)}),`,
        );
      }
      lines.push('};');
      lines.push(
        `const ${varName} = Object.assign((key) => ${varName}_modules[key](), {`,
      );
      lines.push(`  keys: () => Object.keys(${varName}_modules),`);
      lines.push('});');
    }
    lines.push('');
  }

  // 4. Export test contexts object
  lines.push('export const projectTestContexts = {');
  for (const { project } of entries) {
    const varName = `context_${toSafeVarName(project.environmentName)}`;
    lines.push(`  ${JSON.stringify(project.name)}: {`);
    lines.push(`    getTestKeys: () => ${varName}.keys(),`);
    lines.push(`    loadTest: (key) => ${varName}(key),`);
    lines.push(
      `    projectRoot: ${JSON.stringify(normalize(project.rootPath))},`,
    );
    lines.push('  },');
  }
  lines.push('};');
  lines.push('');

  // 5. Backward compatibility exports (use first project as default)
  lines.push('// Backward compatibility: export first project as default');
  lines.push('export const projectConfig = projects[0];');
  lines.push(
    'export const setupLoaders = projectSetupLoaders[projects[0].name] || [];',
  );
  lines.push('const _defaultCtx = projectTestContexts[projects[0].name];');
  lines.push(
    'export const getTestKeys = () => _defaultCtx ? _defaultCtx.getTestKeys() : [];',
  );
  lines.push(
    'export const loadTest = (key) => _defaultCtx ? _defaultCtx.loadTest(key) : Promise.reject(new Error("No project found"));',
  );

  return `${lines.join('\n')}\n`;
};

const htmlTemplate = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Rstest Browser Runner</title>
  </head>
  <body>
    <script type="module" src="/static/js/runner.js"></script>
  </body>
</html>
`;

// Workaround for noisy "removed ..." logs caused by VirtualModulesPlugin.
// Rsbuild suppresses the removed-file log if all removed paths include "virtual":
// https://github.com/web-infra-dev/rsbuild/blob/1258fa9dba5c321a4629b591a6dadbd2e26c6963/packages/core/src/createCompiler.ts#L73-L76
const VIRTUAL_MANIFEST_FILENAME = 'virtual-manifest.ts';

// ============================================================================
// Browser Runtime Lifecycle
// ============================================================================

const IPV4_LOOPBACK_PATTERN = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const MAX_OPEN_IN_EDITOR_BODY_BYTES = 16 * 1024;

const getSingleHeader = (
  value: string | string[] | undefined,
): string | undefined => (Array.isArray(value) ? undefined : value);

const stripIpv6Brackets = (host: string): string =>
  host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;

const isLoopbackHost = (host: string | undefined): boolean => {
  const normalized = stripIpv6Brackets((host ?? 'localhost').trim())
    .toLowerCase()
    .replace(/\.$/, '');
  if (!normalized || normalized === 'localhost' || normalized === '::1') {
    return true;
  }
  const ipv4 = normalized.startsWith('::ffff:')
    ? normalized.slice('::ffff:'.length)
    : normalized;
  return IPV4_LOOPBACK_PATTERN.test(ipv4);
};

const isValidSessionToken = (
  expected: string,
  actual: string | null | undefined,
): boolean => {
  if (!expected || !actual) {
    return false;
  }
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  return (
    expectedBuf.length === actualBuf.length &&
    timingSafeEqual(expectedBuf, actualBuf)
  );
};

const buildAllowedServerOrigins = (
  host: string | undefined,
  port: number,
  extraOrigin?: string,
): Set<string> => {
  const origins = new Set<string>();
  const addOrigin = (raw: string): void => {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origins.
    }
  };
  const addHttpHost = (value: string): void => {
    const unbracketed = stripIpv6Brackets(value);
    const formatted = unbracketed.includes(':')
      ? `[${unbracketed}]`
      : unbracketed;
    addOrigin(`http://${formatted}:${port}`);
  };
  const addLoopback = (): void => {
    addHttpHost('localhost');
    addHttpHost('127.0.0.1');
    addHttpHost('::1');
  };

  const trimmedHost = host?.trim();
  const normalized = trimmedHost
    ? stripIpv6Brackets(trimmedHost).toLowerCase()
    : '';
  if (isLoopbackHost(host)) {
    addLoopback();
    if (trimmedHost) addHttpHost(trimmedHost);
  } else if (normalized === '0.0.0.0' || normalized === '::') {
    addLoopback();
    const localHostname = hostname();
    if (localHostname) addHttpHost(localHostname);
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.address) addHttpHost(entry.address);
      }
    }
  } else if (trimmedHost) {
    addHttpHost(trimmedHost);
  }

  if (extraOrigin) addOrigin(extraOrigin);
  return origins;
};

const isAllowedRequestOrigin = (
  origin: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): boolean => {
  if (!origin || origin === 'null') {
    return false;
  }
  try {
    const parsed = new URL(origin);
    return parsed.origin === origin && allowedOrigins.has(parsed.origin);
  } catch {
    return false;
  }
};

const getRawPathname = (rawUrl: string): string => {
  const withoutQuery = rawUrl.split(/[?#]/, 1)[0] ?? '';
  const protoEnd = withoutQuery.indexOf('://');
  if (protoEnd === -1) {
    return withoutQuery;
  }
  const slashIndex = withoutQuery.indexOf('/', protoEnd + 3);
  return slashIndex === -1 ? '' : withoutQuery.slice(slashIndex);
};

// Match the same route prefix that connect's `middlewares.use('/__open-in-editor', ...)`
// matches (case-insensitive, exact/subpath/dot suffix, with or without server.base)
// against both the raw wire pathname and the parsed pathname so requests like
// `/__open-in-editor/../x` or `/__OPEN-IN-EDITOR` cannot slip through to Rsbuild's
// built-in unauthenticated `launch-editor-middleware`.
const matchesOpenInEditorPath = (
  rawPathname: string,
  parsedPathname: string,
  serverBase?: string,
): boolean => {
  const base = serverBase?.replace(/\/+$/, '').toLowerCase();
  const check = (pathname: string): boolean => {
    let normalized = pathname.toLowerCase();
    if (base && (normalized === base || normalized.startsWith(`${base}/`))) {
      normalized = normalized.slice(base.length) || '/';
    }
    if (!normalized.startsWith('/__open-in-editor')) {
      return false;
    }
    const nextChar = normalized.charAt('/__open-in-editor'.length);
    return nextChar === '' || nextChar === '/' || nextChar === '.';
  };
  return check(rawPathname) || check(parsedPathname);
};

const closeAllProjectServers = (
  servers: Iterable<BrowserProjectServer>,
): Promise<unknown> =>
  Promise.allSettled([...servers].map((server) => server.close()));

const closeWebSocketServer = (server: WebSocketServer): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
  });

// Copy a proxied fetch Response's status + headers onto the Node response,
// dropping content-length (the body is re-sent, so the original length may not
// match).
const copyProxyResponseHeaders = (
  response: Response,
  res: ServerResponse,
): void => {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'content-length') {
      return;
    }
    res.setHeader(key, value);
  });
};

const launchBrowser = async (
  spec: BrowserLaunchSpec,
): Promise<BrowserProviderBrowser> => {
  const runtimeLaunch = await getBrowserProviderImplementation(
    spec.provider,
  ).launchRuntime({
    browserName: spec.browserName,
    headless: spec.headless,
    providerOptions: spec.providerOptions,
  });
  return runtimeLaunch.browser;
};

export const destroyBrowserRuntime = async (
  runtime: BrowserRuntime,
): Promise<void> => {
  await Promise.allSettled([
    runtime.launchPool.closeAll(),
    closeAllProjectServers(runtime.projectServers.values()),
  ]);
  if (runtime.wss) {
    try {
      await closeWebSocketServer(runtime.wss);
    } catch {
      // ignore
    }
  }
  await fs
    .rm(runtime.tempDir, { recursive: true, force: true })
    .catch(() => {});
};

export const createBrowserRuntime = async ({
  context,
  projectEntries: initialProjectEntries,
  browserProjects,
  launchSpecs,
  shardedEntries,
  freezeShardedEntries,
  tempDir,
  isWatchMode,
  containerDistPath,
  containerDevServer,
  configOnly,
  appliedModifyRstestConfigEnvironments,
}: {
  context: InternalContext;
  projectEntries: BrowserProjectEntries[];
  /**
   * The explicit browser-project subset (plan output). Drives launch-option
   * consistency and the container origin (`browserProjects[0]`).
   */
  browserProjects: InternalProjectContext[];
  /**
   * The launch plan deduped from the caller's rows: one derivation owns
   * forces-headless and the launch keys, so the pool plans exactly the
   * launches the rows name.
   */
  launchSpecs: BrowserLaunchSpec[];
  shardedEntries?: Map<string, { entries: Record<string, string> }>;
  freezeShardedEntries?: boolean;
  tempDir: string;
  isWatchMode: boolean;
  containerDistPath?: string;
  containerDevServer?: string;
  configOnly?: boolean;
  appliedModifyRstestConfigEnvironments?: Set<string>;
}): Promise<BrowserRuntime> => {
  // ---- Shared singletons (created once, wired into every project server) ----
  const containerHtmlTemplate = containerDistPath
    ? await fs.readFile(join(containerDistPath, 'index.html'), 'utf-8')
    : null;

  type ContainerPayload = { serialized: string; html: string | null };
  const containersById = new Map<string, ContainerPayload>();
  let defaultContainer: ContainerPayload = { serialized: 'null', html: null };
  // Reserved extension seam for future browser-side capabilities.
  const dispatchHandlers = new Map<string, BrowserDispatchHandler>();
  const waitForBuilds: (() => Promise<void>)[] = [];
  let buildGeneration = 0;

  const setContainerOptions = (
    options: BrowserHostConfig,
    containerId?: string,
  ): void => {
    const serialized = serializeForInlineScript(options);
    const payload: ContainerPayload = {
      serialized,
      html: containerHtmlTemplate
        ? containerHtmlTemplate.replace(OPTIONS_PLACEHOLDER, serialized)
        : null,
    };
    if (containerId !== undefined) {
      containersById.set(containerId, payload);
    } else {
      defaultContainer = payload;
    }
  };

  const resolveContainer = (containerId: string | null): ContainerPayload => {
    if (containerId) {
      return containersById.get(containerId) ?? defaultContainer;
    }
    if (containersById.size === 1) {
      return containersById.values().next().value!;
    }
    return defaultContainer;
  };

  // Launch specs resolve once at the caller (the fields that would change
  // them — `browser.instances`/`provider`/`headless`/`port` — are forbidden to
  // `modifyRstestConfig`, so a first-cycle hook can never add launches), and
  // one resolution feeds both the launch list and every default-launch
  // reader (`launchSpecs[0]`).
  let projectEntries = initialProjectEntries;
  // Created with the runtime so the per-project watch plugins and the
  // controller's rerun closures share one state whose lifetime matches the
  // compilers holding the diffed chunks.
  const watchState = createBrowserWatchState();
  const manifestModules: Array<{
    manifestPath: string;
    project: InternalProjectContext;
    modules: Record<string, string>;
    virtualModules: Record<string, string>;
  }> = [];

  // No browser launches at construction, so the config-only runtime shares it.
  const hasHeadedLaunch = launchSpecs.some((spec) => !spec.headless);
  const wsToken = hasHeadedLaunch
    ? randomBytes(24).toString('base64url')
    : undefined;
  const launchPool = createLaunchPool({
    specs: launchSpecs,
    cap: getHeadlessConcurrency(context, Number.POSITIVE_INFINITY),
    launch: launchBrowser,
  });

  const createRuntimeWithoutProvider = (): BrowserRuntime => {
    const firstProject = browserProjects[0]!;
    return {
      projectServers: new Map(),
      containerServer: {
        projectName: firstProject.name,
        environmentName: firstProject.environmentName,
        rsbuildInstance: undefined as unknown as RsbuildInstance,
        close: async () => {},
        host: 'localhost',
        port: 0,
        allowedOrigins: new Set(),
        permissions: { allowWrite: false, allowExec: false },
        manifestPath: '',
      },
      launchSpecs,
      launchPool,
      tempDir,
      setContainerOptions,
      dispatchHandlers,
      projectEntries,
      watchState,
    };
  };

  const getProjectEntry = (project: InternalProjectContext) =>
    projectEntries.find(
      (item) => item.project.environmentName === project.environmentName,
    );

  const refreshManifestModule = (manifestModule: {
    manifestPath: string;
    project: InternalProjectContext;
    modules: Record<string, string>;
    virtualModules: Record<string, string>;
  }): void => {
    const entry = getProjectEntry(manifestModule.project);
    for (const virtualPath of Object.keys(manifestModule.virtualModules)) {
      if (virtualPath !== manifestModule.manifestPath) {
        delete manifestModule.virtualModules[virtualPath];
      }
    }
    Object.assign(manifestModule.virtualModules, entry?.virtualModules);
    manifestModule.modules[manifestModule.manifestPath] =
      generateManifestModule({
        manifestPath: manifestModule.manifestPath,
        entries: [
          {
            project: manifestModule.project,
            testFiles: entry?.testFiles ?? [],
            setupFiles: entry?.setupFiles ?? [],
          },
        ],
        isWatchMode,
      });
  };

  const refreshProjectEntries = async (): Promise<void> => {
    validateBrowserConfig(context);
    const updatedShardedEntries = freezeShardedEntries
      ? shardedEntries
      : context.normalizedConfig.shard
        ? await resolveShardedEntries(context)
        : shardedEntries;
    projectEntries = await resolveProjectEntries(
      context,
      updatedShardedEntries,
      browserProjects,
      { applyFileFilters: !isWatchMode || Boolean(configOnly) },
    );
    for (const manifestModule of manifestModules) {
      refreshManifestModule(manifestModule);
    }
  };

  // Rstest internal aliases that must not be overridden by user config
  const browserRuntimePath = fileURLToPath(
    import.meta.resolve('@rstest/core/internal/browser-runtime'),
  );

  // Shared by every project — only the per-project virtual manifest
  // alias varies (one virtual manifest per server).
  const staticRstestAliases = {
    // User test code `import { describe, it } from '@rstest/core'` is NOT
    // aliased: `applyWebMockRspackConfig` keeps the request external against
    // `globalThis['@rstest/core']` (node parity), which also keeps the mock
    // hoister's provider-import ordering correct for `rs.hoisted` callbacks.
    // User test code: import { page } from '@rstest/browser'
    '@rstest/browser': resolveBrowserDistFile('client/index.js'),
    // Browser runner runtime APIs
    // Uses dist file with extractSourceMap to preserve sourcemap chain for inline snapshots
    '@rstest/core/internal/browser-runtime': browserRuntimePath,
  };

  // rspack `define` replaces `process.env` / `import.meta.env` with this literal
  // expression. JSON.stringify reproduces the exact double-quoted `"rstest.env"`
  // text, so the owned key can never drift from the runtime
  // `Symbol.for(RSTEST_ENV_SYMBOL_KEY)` sites.
  const rstestEnvDefine = `globalThis[Symbol.for(${JSON.stringify(
    RSTEST_ENV_SYMBOL_KEY,
  )})]`;

  // Serve prebuilt container assets (SPA) via sirv (container origin only)
  const serveContainer = containerDistPath
    ? sirv(containerDistPath, {
        dev: false,
        single: 'index.html',
      })
    : null;

  const containerDevBase = containerDevServer
    ? new URL(containerDevServer)
    : null;

  const respondWithDevServerHtml = async (
    url: URL,
    res: ServerResponse,
  ): Promise<boolean> => {
    if (!containerDevBase) {
      return false;
    }

    try {
      const target = new URL(url.pathname + url.search, containerDevBase);
      const response = await fetch(target);
      if (!response.ok) {
        return false;
      }

      let html = await response.text();
      html = html.replace(
        OPTIONS_PLACEHOLDER,
        resolveContainer(url.searchParams.get('containerId')).serialized,
      );

      copyProxyResponseHeaders(response, res);
      res.setHeader('Content-Type', 'text/html');
      res.end(html);
      return true;
    } catch (error) {
      logger.debug(
        `[Browser UI] Failed to fetch container HTML from dev server: ${String(error)}`,
      );
      return false;
    }
  };

  const proxyDevServerAsset = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> => {
    if (!containerDevBase || !req.url) {
      return false;
    }

    try {
      const target = new URL(req.url, containerDevBase);
      const response = await fetch(target);
      if (!response.ok) {
        return false;
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      copyProxyResponseHeaders(response, res);
      res.end(buffer);
      return true;
    } catch (error) {
      logger.debug(
        `[Browser UI] Failed to proxy asset from dev server: ${String(error)}`,
      );
      return false;
    }
  };

  const parseRequestUrl = (rawUrl: string): URL | null => {
    try {
      return new URL(rawUrl, 'http://localhost');
    } catch {
      return null;
    }
  };

  const serveContainerRoute = async (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ): Promise<void> => {
    if (!req.url) {
      next();
      return;
    }

    const url = parseRequestUrl(req.url);
    if (!url) {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }
    if (url.pathname === '/') {
      if (await respondWithDevServerHtml(url, res)) {
        return;
      }

      const html =
        resolveContainer(url.searchParams.get('containerId')).html ??
        containerHtmlTemplate?.replace(OPTIONS_PLACEHOLDER, 'null');

      if (html) {
        res.setHeader('Content-Type', 'text/html');
        res.end(html);
        return;
      }

      res.statusCode = 502;
      res.end('Container UI is not available.');
      return;
    }

    if (url.pathname.startsWith('/container-static/')) {
      if (await proxyDevServerAsset(req, res)) {
        return;
      }

      if (serveContainer) {
        serveContainer(req, res, next);
        return;
      }

      res.statusCode = 502;
      res.end('Container assets are not available.');
      return;
    }

    next();
  };

  // ---- Build one isolated rsbuild instance + dev server per project ----
  const projectServers = new Map<string, BrowserProjectServer>();
  const buildProjectServer = async (
    project: InternalProjectContext,
    isContainerServer: boolean,
  ): Promise<BrowserProjectServer> => {
    const manifestPath = join(
      tempDir,
      toSafeVarName(project.environmentName),
      VIRTUAL_MANIFEST_FILENAME,
    );
    const entry = getProjectEntry(project);
    const virtualModules = {
      ...(entry?.virtualModules ?? {}),
      [manifestPath]: generateManifestModule({
        manifestPath,
        entries: [
          {
            project,
            testFiles: entry?.testFiles ?? [],
            setupFiles: entry?.setupFiles ?? [],
          },
        ],
        isWatchMode,
      }),
    };
    const virtualModulesPlugin = new rspack.experiments.VirtualModulesPlugin(
      virtualModules,
    );
    manifestModules.push({
      manifestPath,
      project,
      modules: virtualModules,
      virtualModules,
    });

    const rstestInternalAliases = {
      __rstest_virtual_browser_manifest__: manifestPath,
      ...staticRstestAliases,
    };

    const enableHmr = shouldEnableBrowserHmr(isWatchMode, project);

    const rsbuildInstance = await createRsbuild({
      callerName: 'rstest',
      rsbuildConfig: {
        root: context.rootPath,
        mode: 'development',
        server: {
          printUrls: false,
          // Each project gets its own dev server. Honor an explicitly
          // configured port; otherwise keep the historical 4000 default for the
          // container server and let the OS assign free ports for the rest, so
          // multiple projects never collide on one port.
          port:
            project.normalizedConfig.browser.port ??
            (isContainerServer ? 4000 : 0),
          strictPort: project.normalizedConfig.browser.strictPort,
          // User plugins may emit index.html; register before Rsbuild's HTML
          // completion middleware so `/` remains owned by the Browser UI.
          setup: isContainerServer
            ? ({ server }) => {
                server.middlewares.use(serveContainerRoute);
              }
            : undefined,
        },
        dev: createBrowserRsbuildDevConfig(enableHmr),
        environments: {
          [project.environmentName]:
            getBrowserRsbuildEnvironmentConfig(project),
        },
      },
    });

    initModifyRstestConfigHooks(
      context,
      rsbuildInstance,
      [project],
      [project],
      {
        getEnvironmentConfig: getBrowserRsbuildEnvironmentConfig,
        onModifyRstestConfigApplied: refreshProjectEntries,
        appliedEnvironmentNames: appliedModifyRstestConfigEnvironments,
      },
    );

    // Add plugin to merge user Rsbuild config with rstest required config
    rsbuildInstance.addPlugins([
      // Same mock runtime as the node build (importActual doppelganger rule +
      // mock webpack runtime module); order-insensitive and self-contained.
      pluginMockRuntime,
      {
        name: 'rstest:browser-user-config',
        setup(api) {
          api.modifyRsbuildConfig({
            order: 'post',
            handler(config) {
              // The host owns HTTP and process signals, so Rsbuild must not create its own server.
              // Pin after user hooks because they can override the base config.
              config.server = { ...config.server, middlewareMode: true };
            },
          });
          if (context.command === 'list') {
            let testEntryPaths: Set<string> | undefined;
            const getTestEntryPaths = () =>
              (testEntryPaths ??= new Set(
                getProjectEntry(project)?.testFiles.map(normalize) ?? [],
              ));

            api.transform(
              {
                test: (resourcePath) =>
                  getTestEntryPaths().has(normalize(resourcePath)),
              },
              ({ code, resourcePath }) => ({
                code: `${code}\nif (__webpack_require__.rstest_register_browser_test_entry && __webpack_module__.id != null) {
  __webpack_require__.rstest_register_browser_test_entry(${JSON.stringify(normalize(resourcePath))}, __webpack_module__.id);
}`,
              }),
            );
          }

          // Internal extension entry: register host dispatch handlers without
          // coupling scheduling to individual capability implementations.
          (api as { expose?: (name: string, value: unknown) => void }).expose?.(
            'rstest:browser',
            {
              registerDispatchHandler: (
                namespace: string,
                handler: BrowserDispatchHandler,
              ) => {
                dispatchHandlers.set(namespace, handler);
              },
            },
          );

          api.modifyEnvironmentConfig({
            handler: (config, { mergeEnvironmentConfig, name }) => {
              if (name !== project.environmentName) {
                return config;
              }

              const userRsbuildConfig = project.normalizedConfig;
              const { coverage } = userRsbuildConfig;
              const omitSourceContent =
                context.command === 'run' &&
                (!coverage.enabled || coverage.provider === 'istanbul') &&
                resolveBrowserInstances(project).every(
                  ({ headless }) => headless,
                );
              const buildCache = resolveProjectBuildCache({
                context,
                project,
              });
              const setupFiles = getProjectEntry(project)?.setupFiles ?? [];
              // Merge order: current config -> userConfig -> rstest required config (highest priority)
              const merged = mergeEnvironmentConfig(
                config,
                {
                  ...userRsbuildConfig,
                  performance: buildCache
                    ? {
                        ...userRsbuildConfig.performance,
                        buildCache,
                      }
                    : userRsbuildConfig.performance,
                },
                {
                  resolve: {
                    alias: rstestInternalAliases,
                  },
                  source: {
                    define: {
                      'process.env': rstestEnvDefine,
                      'import.meta.env': rstestEnvDefine,
                    },
                  },
                  output: {
                    target: 'web',
                    // Inline snapshots need line and column mappings.
                    sourceMap: {
                      js: omitSourceContent
                        ? 'nosources-source-map'
                        : 'source-map',
                    },
                    // Every project server compiles the same asset names
                    // (`static/js/runner.js`, ...). With `dev.writeToDisk`
                    // (debug mode) the middleware serves from disk, so a
                    // shared dist dir would be last-writer-wins and one
                    // project's server would deliver another project's
                    // bundle — keep each project's output isolated, inside
                    // the run's temp dir so teardown removes it.
                    distPath: {
                      root: join(
                        tempDir,
                        'server',
                        toSafeVarName(project.environmentName),
                      ),
                    },
                  },
                  tools: {
                    swc: (swcConfig) => {
                      // Fixture dependency discovery reads callback parameters
                      // through Function#toString(). Playwright's supported
                      // browsers all support parameter destructuring, so keep
                      // that syntax intact in the browser test bundle.
                      swcConfig.env ??= {};
                      swcConfig.env.exclude = Array.from(
                        new Set([
                          ...(swcConfig.env.exclude ?? []),
                          'transform-parameters',
                        ]),
                      );
                    },
                    rspack: (rspackConfig) => {
                      rspackConfig.mode = 'development';
                      // Web parameterization of the node mock transform:
                      // RstestPlugin (hoist + path injection), the
                      // `@rstest/core` global external, and
                      // `exportsPresence: 'warn'`.
                      applyWebMockRspackConfig(rspackConfig, {
                        rspack,
                        rootPath: project.rootPath,
                      });
                      // lazyCompilation's only delivery transport is the HMR
                      // runtime, so it follows the same gate as HMR (see
                      // `shouldEnableBrowserHmr`): headed watch only, everything
                      // else compiles eagerly.
                      rspackConfig.lazyCompilation = enableHmr
                        ? createBrowserLazyCompilationConfig(setupFiles)
                        : false;
                      rspackConfig.plugins = rspackConfig.plugins || [];
                      rspackConfig.plugins.push(
                        new RstestBrowserRuntimePlugin(
                          dirname(browserRuntimePath),
                        ),
                      );
                      rspackConfig.plugins.push(virtualModulesPlugin);

                      if (!configOnly) {
                        rspackConfig.plugins.push({
                          apply(compiler: Rspack.Compiler) {
                            let build = createDeferredPromise<
                              Error | undefined
                            >();
                            compiler.hooks.watchRun.tap(
                              'rstest:browser-ready',
                              () => {
                                buildGeneration++;
                                const previous = build;
                                build = createDeferredPromise<
                                  Error | undefined
                                >();
                                previous.resolve(undefined);
                              },
                            );
                            compiler.hooks.afterDone.tap(
                              'rstest:browser-ready',
                              () => {
                                const completed = build;
                                // Rspack reattaches its watcher on the next tick after
                                // done hooks. Publishing readiness inside those hooks
                                // lets an empty watch add files before they are watched.
                                process.nextTick(() =>
                                  completed.resolve(undefined),
                                );
                              },
                            );
                            compiler.hooks.failed.tap(
                              'rstest:browser-ready',
                              (error) => {
                                // Before the session exists, `waitForBuilds`
                                // throws this and the launch fails with it.
                                // Once the session is live, this hook is the
                                // only path that reports a failed compile.
                                build.resolve(new CompileFailedError(error));
                                // Non-watch binds the callback after scheduling but keeps hooks disabled until teardown.
                                if (watchState.hooksEnabled) {
                                  watchState.signalFatalCompile?.(error);
                                }
                              },
                            );
                            waitForBuilds.push(async () => {
                              let pending;
                              do {
                                pending = build;
                                const error = await pending.promise;
                                if (error) {
                                  throw error;
                                }
                              } while (pending !== build);
                            });
                          },
                        });
                      }

                      applyDefaultWatchOptions(
                        rspackConfig,
                        isWatchMode,
                        context.normalizedConfig,
                        project.rootPath,
                      );
                    },
                  },
                },
              );

              // Completely overwrite entry to prevent Rsbuild default entry detection from taking effect.
              // In browser mode, entry is fully controlled by rstest (not user's src/index.ts).
              // This must be done after mergeEnvironmentConfig to ensure highest priority.
              merged.source = merged.source || {};
              merged.source.entry = {
                runner: resolveBrowserDistFile('client/runner.js'),
              };

              return merged;
            },
            // Execute after all other plugins to ensure rstest's entry config has the highest priority
            order: 'post',
          });
        },
      },
    ]);

    // Register watch plugin if in watch mode
    if (isWatchMode) {
      rsbuildInstance.addPlugins([
        {
          name: 'rstest:browser-watch',
          setup(api) {
            api.onBeforeDevCompile(() => {
              watchState.compileStartTimes.set(project.name, Date.now());
              if (!watchState.hooksEnabled) {
                return;
              }
              logger.log(color.cyan('\nFile changed, re-running tests...\n'));
            });

            api.onAfterDevCompile(async ({ stats }) => {
              const compileStart = watchState.compileStartTimes.get(
                project.name,
              );
              if (compileStart !== undefined) {
                watchState.compileStartTimes.delete(project.name);
                // Only change-triggered compiles feed the pending rerun's
                // build phase (the initial build is the initial run's
                // buildTime). Parallel project compiles overlap; the longest
                // one bounds the rerun's build phase.
                if (watchState.hooksEnabled) {
                  watchState.pendingBuildTimeMs = Math.max(
                    watchState.pendingBuildTimeMs,
                    Date.now() - compileStart,
                  );
                }
              }
              // Collect hashes even during initial build to establish baseline
              if (stats) {
                // This compiler only ever holds this project's entries; keep
                // the hash baseline unfiltered so interactive `p` filter
                // changes never drop untouched files from the diff baseline.
                const [projectEntry] = await collectProjectEntries(
                  context,
                  [project],
                  { applyFileFilters: false },
                );
                const entryTestFiles = new Set<string>(
                  collectWatchTestFiles(projectEntry ? [projectEntry] : []).map(
                    (file) => file.testPath,
                  ),
                );
                const setupFiles = new Set<string>(
                  (projectEntry?.setupFiles ?? []).map((file) =>
                    normalize(file),
                  ),
                );

                let state = watchState.invalidation.get(project.name);
                if (!state) {
                  state = {};
                  watchState.invalidation.set(project.name, state);
                }

                const statsJson = stats.toJson({ all: true });
                const affected = getAffectedTestFiles({
                  chunks: statsJson.chunks,
                  entryTestFiles,
                  setupFiles,
                  state,
                });

                if (affected.length > 0) {
                  const pending =
                    watchState.pendingAffectedTestFiles.get(project.name) ??
                    new Set<string>();
                  for (const file of affected) {
                    pending.add(file);
                  }
                  watchState.pendingAffectedTestFiles.set(
                    project.name,
                    pending,
                  );
                  logger.debug(
                    `[Watch] Affected test files: ${affected.join(', ')}`,
                  );
                }
              }

              if (!watchState.hooksEnabled) {
                return;
              }

              // This plugin outlives controller entries, so dispatch through
              // the current trigger. The dev server keeps its filesystem watcher
              // detached until this hook settles, and dispatch may wait for an
              // active cycle to interrupt, so hand it off without holding the
              // hook open.
              void watchState.triggerRerun?.().catch((error: unknown) => {
                watchState.signalFatalCompile?.(
                  error instanceof Error ? error : new Error(String(error)),
                );
              });
            });
          },
        },
      ]);
    }

    if (configOnly) {
      await rsbuildInstance.initConfigs({ action: 'dev' });
      return {
        projectName: project.name,
        environmentName: project.environmentName,
        rsbuildInstance,
        close: async () => {},
        host: 'localhost',
        port: 0,
        allowedOrigins: new Set(),
        permissions: { allowWrite: false, allowExec: false },
        manifestPath,
      };
    }

    // Register coverage plugin if this project enables coverage
    const coverage = project.normalizedConfig.coverage;
    if (coverage?.enabled && context.command !== 'list') {
      const { pluginCoverage } = await loadCoverageProvider(
        coverage,
        context.rootPath,
      );
      rsbuildInstance.addPlugins([pluginCoverage(coverage)]);
    }

    rsbuildInstance.onBeforeCreateCompiler(() => {
      if (rsbuildInstance.getNormalizedConfig().server.https) {
        throw new Error('[rstest] Browser mode does not support server.https.');
      }
    });

    let serverSecurity:
      | {
          allowedOrigins: ReadonlySet<string>;
          allowExec: boolean;
          serverBase: string;
        }
      | undefined;

    // Register before Rsbuild's built-in middlewares so Rsbuild's own unauthenticated
    // `/__open-in-editor` (`launch-editor-middleware`) is never reachable on any
    // browser server (container, non-container, or headless).
    rsbuildInstance.onBeforeStartDevServer({
      order: 'pre',
      handler: ({ server: rsbuildDevServer }) => {
        rsbuildDevServer.middlewares.use(
          async (
            req: IncomingMessage,
            res: ServerResponse,
            next: () => void,
          ) => {
            if (!req.url) {
              next();
              return;
            }
            const url = parseRequestUrl(req.url);
            if (!url) {
              res.statusCode = 400;
              res.end('Bad Request');
              return;
            }
            const rawPathname = getRawPathname(req.url);
            if (
              !matchesOpenInEditorPath(
                rawPathname,
                url.pathname,
                serverSecurity?.serverBase,
              )
            ) {
              next();
              return;
            }
            const endWith = (status: number, message: string): void => {
              res.statusCode = status;
              res.end(message);
            };
            if (
              !isContainerServer ||
              !hasHeadedLaunch ||
              !wsToken ||
              !serverSecurity
            ) {
              endWith(403, 'Forbidden');
              return;
            }
            if (
              rawPathname !== '/__open-in-editor' ||
              url.pathname !== '/__open-in-editor'
            ) {
              endWith(404, 'Not Found');
              return;
            }
            if (req.method !== 'POST') {
              res.setHeader('Allow', 'POST');
              endWith(405, 'Method Not Allowed');
              return;
            }
            const enabledRoots = Array.from(
              new Set(
                browserProjects
                  .filter((item) => {
                    const registered = projectServers.get(item.name);
                    return registered
                      ? registered.permissions.allowExec
                      : item.name === project.name && serverSecurity!.allowExec;
                  })
                  .map((item) => item.rootPath),
              ),
            );
            const secFetchSite = req.headers['sec-fetch-site'];
            if (
              enabledRoots.length === 0 ||
              (secFetchSite !== undefined &&
                getSingleHeader(secFetchSite) !== 'same-origin') ||
              !isAllowedRequestOrigin(
                getSingleHeader(req.headers.origin),
                serverSecurity.allowedOrigins,
              ) ||
              !isValidSessionToken(
                wsToken,
                getSingleHeader(req.headers[RSTEST_TOKEN_HEADER.toLowerCase()]),
              )
            ) {
              endWith(403, 'Forbidden');
              return;
            }
            const contentType = req.headers['content-type'];
            if (
              typeof contentType !== 'string' ||
              !contentType.toLowerCase().startsWith('application/json')
            ) {
              endWith(415, 'Content-Type must be application/json.');
              return;
            }
            let file: string;
            try {
              const chunks: Buffer[] = [];
              let totalBytes = 0;
              for await (const chunk of req) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                totalBytes += buf.length;
                if (totalBytes > MAX_OPEN_IN_EDITOR_BODY_BYTES) {
                  endWith(413, 'Request body too large.');
                  return;
                }
                chunks.push(buf);
              }
              const body = JSON.parse(
                Buffer.concat(chunks).toString('utf8'),
              ) as unknown;
              const rawFile =
                body && typeof body === 'object' && 'file' in body
                  ? (body as { file?: unknown }).file
                  : undefined;
              if (typeof rawFile !== 'string' || !rawFile.trim()) {
                endWith(400, 'Missing file parameter.');
                return;
              }
              file = await resolveContainedPath({
                filepath: rawFile.trim(),
                baseRoot: project.rootPath,
                allowedRoots: enabledRoots,
                operation: 'open file in editor',
              });
              const stat = await fs.stat(file).catch(() => null);
              if (!stat?.isFile()) {
                endWith(400, 'Target file does not exist.');
                return;
              }
            } catch (error) {
              endWith(
                error instanceof BrowserSecurityError ? error.statusCode : 400,
                error instanceof BrowserSecurityError
                  ? error.message
                  : 'Invalid request.',
              );
              return;
            }
            try {
              await openEditor([{ file }]);
              res.statusCode = 204;
              res.end();
            } catch (error) {
              logger.debug(
                `[Browser UI] Failed to open editor: ${String(error)}`,
              );
              endWith(500, 'Failed to open editor');
            }
          },
        );
      },
    });

    const devServer = await rsbuildInstance.createDevServer({
      getPortSilently: true,
    });
    const server = createServer(devServer.middlewares);
    let closePromise: Promise<void> | undefined;
    const close = () =>
      (closePromise ??= (async () => {
        await Promise.all([
          devServer.close(),
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
        ]);
      })());

    if (isDebug()) {
      await rsbuildInstance.inspectConfig({
        writeToDisk: true,
        // The server's own distPath is isolated per project inside the run's
        // temp dir (removed at teardown); keep the debug artifacts at the
        // project's stable dist root so they survive the run and stay where
        // the docs point users to.
        outputPath: resolve(
          context.rootPath,
          context.normalizedConfig.output.distPath.root,
          '.rsbuild',
        ),
        extraConfigs: {
          rstest: {
            ...context.normalizedConfig,
            projects: [project.normalizedConfig],
          },
        },
      });
    }

    const serverConfig = rsbuildInstance.getNormalizedConfig().server;
    const serverHost = serverConfig.host;
    const port = devServer.port;
    const projectHasHeaded =
      hasHeadedLaunch &&
      resolveBrowserInstances(project).some((instance) => !instance.headless);
    const allowWrite = isLoopbackHost(serverHost);
    if (!allowWrite) {
      logger.warn(
        color.yellow(
          `Browser mode dev server for project "${project.name}" is listening on non-loopback host "${serverHost}". ` +
            'Disabling browser disk writes and open-in-editor for security.',
        ),
      );
    }
    const permissions = {
      allowWrite,
      allowExec: allowWrite && projectHasHeaded,
    };
    const allowedOrigins = buildAllowedServerOrigins(
      serverHost,
      port,
      isContainerServer ? containerDevBase?.origin : undefined,
    );
    serverSecurity = {
      allowedOrigins,
      allowExec: permissions.allowExec,
      serverBase: serverConfig.base,
    };

    devServer.middlewares.use(
      (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        if (!req.url) {
          next();
          return;
        }
        const url = parseRequestUrl(req.url);
        if (!url) {
          res.statusCode = 400;
          res.end('Bad Request');
          return;
        }
        if (url.pathname === '/runner.html') {
          res.setHeader('Content-Type', 'text/html');
          res.end(htmlTemplate);
          return;
        }
        next();
      },
    );

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, serverHost, () => {
          server.off('error', reject);
          resolve();
        });
      });
      devServer.connectWebSocket({ server });
      await devServer.afterListen();
    } catch (error) {
      await close();
      throw error;
    }

    return {
      projectName: project.name,
      environmentName: project.environmentName,
      rsbuildInstance,
      close,
      host: serverHost,
      port,
      allowedOrigins,
      permissions,
      manifestPath,
    };
  };

  // Build each project's server sequentially. Servers must bind ports one at a
  // time: projects may share a configured port and rely on strictPort:false
  // bumping to the next free one, which races under concurrent listen().
  try {
    for (const [index, project] of browserProjects.entries()) {
      const server = await buildProjectServer(project, index === 0);
      projectServers.set(server.projectName, server);
    }
  } catch (error) {
    await closeAllProjectServers(projectServers.values());
    throw error;
  }

  if (configOnly) {
    return createRuntimeWithoutProvider();
  }

  // browserProjects is non-empty (buildBrowserRuntimeRows throws otherwise)
  // and index 0 is the designated container origin.
  const containerServer = projectServers.get(browserProjects[0]!.name)!;

  // Start the container RPC WebSocket server only when a headed container UI
  // exists. Bind it to the container server's host (loopback by default) and
  // enforce both the Origin allowlist and per-session token on upgrades.
  let wss: WebSocketServer | undefined;
  let wsPort: number | undefined;
  if (hasHeadedLaunch && wsToken) {
    const wsHost = containerServer.host || 'localhost';
    wss = new WebSocketServer({
      host: wsHost,
      port: 0,
      verifyClient: (info, callback) => {
        if (
          !isAllowedRequestOrigin(
            getSingleHeader(info.req.headers.origin),
            containerServer.allowedOrigins,
          )
        ) {
          callback(false, 403, 'Forbidden WebSocket origin');
          return;
        }
        let providedToken: string | undefined;
        if (info.req.url) {
          try {
            const values = new URL(
              info.req.url,
              'http://localhost',
            ).searchParams.getAll('token');
            providedToken = values.length === 1 ? values[0] : undefined;
          } catch {
            providedToken = undefined;
          }
        }
        if (!isValidSessionToken(wsToken, providedToken)) {
          callback(false, 403, 'Forbidden WebSocket token');
          return;
        }
        callback(true);
      },
    });
    await new Promise<void>((resolve, reject) => {
      wss!.once('listening', resolve);
      wss!.once('error', reject);
    });
    wsPort = (wss.address() as AddressInfo).port;
    logger.debug(
      `[Browser UI] WebSocket server started on ${wsHost}:${wsPort}`,
    );
  }

  // No browser launches here: the pool starts each one the first time a row
  // leases it, so a launch failure surfaces from the lane that needed it.
  try {
    let generation;
    do {
      generation = buildGeneration;
      await Promise.all(waitForBuilds.map((waitForBuild) => waitForBuild()));
      // A finished project can rebuild while another project is still starting.
    } while (generation !== buildGeneration);
    return {
      projectServers,
      containerServer,
      launchSpecs,
      launchPool,
      wsPort,
      wsToken,
      tempDir,
      setContainerOptions,
      dispatchHandlers,
      wss,
      projectEntries,
      watchState,
    };
  } catch (error) {
    await closeAllProjectServers(projectServers.values());
    if (wss) {
      await closeWebSocketServer(wss);
    }
    throw error;
  }
};

export async function resolveProjectEntries(
  context: InternalContext,
  shardedEntries: Map<string, { entries: Record<string, string> }> | undefined,
  browserProjects: InternalProjectContext[],
  options?: { applyFileFilters?: boolean },
): Promise<BrowserProjectEntries[]> {
  if (shardedEntries) {
    const projectEntries: BrowserProjectEntries[] = [];
    for (const project of browserProjects) {
      const entryInfo = shardedEntries.get(project.environmentName);
      if (entryInfo && Object.keys(entryInfo.entries).length > 0) {
        const setup = materializeVirtualSetupFiles(
          getSetupFiles(project.normalizedConfig.setupFiles, project.rootPath),
          project.rootPath,
        );
        const materializedSetupFiles = Object.values(setup.setupFiles);
        excludeVirtualSetupFromCoverage(
          context.normalizedConfig.coverage,
          setup.virtualModules,
        );
        excludeVirtualSetupFromCoverage(
          project.normalizedConfig.coverage,
          setup.virtualModules,
        );
        projectEntries.push({
          project,
          setupFiles: materializedSetupFiles,
          virtualModules: setup.virtualModules,
          testFiles: Object.values(entryInfo.entries),
        });
      }
    }
    return projectEntries;
  }
  return collectProjectEntries(context, browserProjects, options);
}
