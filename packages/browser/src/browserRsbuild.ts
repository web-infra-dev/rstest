import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { type AddressInfo, isIPv6 } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Rspack, BrowserName } from '@rstest/core';
import {
  applyRstestWatchIgnored,
  applyWebMockRspackConfig,
  color,
  CompileFailedError,
  createDeferred,
  escapeRegExp,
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
  toError,
} from '@rstest/core/internal/browser';
import openEditor from 'open-editor';
import { dirname, join, normalize, relative, resolve } from 'pathe';
import picomatch from 'picomatch';
import sirv from 'sirv';
import { WebSocketServer } from 'ws';
import { validateBrowserConfig } from './configValidation';
import type { ContainerRpcHub } from './containerRpc';
import type { HeadedRunRegistry } from './headedRunRegistry';
import { toContextKey } from './pathUtils';
import {
  assertPathWithinRoot,
  createSessionToken,
  isValidSessionToken,
} from './hostSecurity';
import {
  type BrowserDispatchHandler,
  type BrowserHostConfig,
  type BrowserProjectRuntime,
  type BrowserViewport,
  RSTEST_BROWSER_CACHE_CLEANERS_KEY,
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
import { DEFAULT_BROWSER_VIEWPORT, type ViewportSize } from './viewport';
import { resolveBrowserViewportPreset } from './viewportPresets';
import {
  type BrowserWatchInvalidationState,
  type BrowserWatchReachability,
  collectBrowserWatchReachability,
  resolveAffectedBrowserTestFiles,
} from './watchInvalidation';
import { collectWatchTestFiles } from './watchRerunPlanner';

const { createRsbuild, logger: RsbuildLogger, rspack } = rsbuild;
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
function __rstest_clean_browser_module_cache__(moduleIds) {
  for (var i = 0; i < moduleIds.length; i++) {
    var id = moduleIds[i];
    if (id !== undefined && id !== null) {
      delete __webpack_module_cache__[id];
    }
  }
}

(globalThis[${JSON.stringify(RSTEST_BROWSER_CACHE_CLEANERS_KEY)}] ??= new Set()).add(__rstest_clean_browser_module_cache__);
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

      if (isDebug) {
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
  origin: string;
  manifestPath: string;
};

export const resolveBrowserServerOrigin = ({
  host,
  boundAddress,
  port,
}: {
  host: string;
  boundAddress: string;
  port: number;
}): string => {
  let originHost: string;
  if (boundAddress === '0.0.0.0') {
    originHost = '127.0.0.1';
  } else if (boundAddress === '::') {
    originHost = '[::1]';
  } else {
    originHost = isIPv6(host) ? `[${host}]` : host;
  }
  return new URL(`http://${originHost}:${port}`).origin;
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
  /** Whether file-change dev compiles should automatically dispatch reruns. */
  autoRun: boolean;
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
  // clobber another's (missed reruns) and collide on compiler-local module
  // identifiers.
  invalidation: Map<string, BrowserWatchInvalidationState>;
  // Affected files accumulated per project until a rerun drains them, so a
  // compile finishing while another project's rerun is being planned (or while
  // the initial test run is still executing) cannot drop pending work.
  pendingAffectedTestFiles: Map<string, Set<string>>;
  // True if a post-baseline compile finished while `hooksEnabled` was false
  // (during the initial test run), so the coordinator knows to check for
  // disk test-file additions/deletions once watch hooks are armed.
  hasPendingInitialRunCompile: boolean;
  // Fatal compile error observed after initial startup while `hooksEnabled`
  // was still false, replayed once `signalFatalCompile` is bound.
  pendingFatalCompileError?: Error;
  // Test files a file-set update retired, held until the next cycle's outcome
  // carries them: core prunes reporter state from the outcome, not from here.
  pendingDeletedTestFiles: TestFileInfo[];
  removeFailureScreenshots?: (testFiles: TestFileInfo[]) => void;
  awaitFailureScreenshotCleanups?: () => Promise<void>;
  // Per-project compile start times and the accumulated compile duration of
  // the pending rerun, so the rerun's finalize reports the real buildTime.
  // `buildTimeGeneration` increments on every post-baseline compile duration
  // update so async startup-drift checks never clobber a newer compile's time.
  compileStartTimes: Map<string, number>;
  pendingBuildTimeMs: number;
  buildTimeGeneration: number;
};

const createBrowserWatchState = (): BrowserWatchState => ({
  lastTestFiles: [],
  hooksEnabled: false,
  autoRun: true,
  headedContainers: new Map(),
  invalidation: new Map(),
  pendingAffectedTestFiles: new Map(),
  hasPendingInitialRunCompile: false,
  pendingDeletedTestFiles: [],
  compileStartTimes: new Map(),
  pendingBuildTimeMs: 0,
  buildTimeGeneration: 0,
});

export const hasPendingAffectedTestFiles = (
  watchState: BrowserWatchState,
): boolean => {
  for (const files of watchState.pendingAffectedTestFiles.values()) {
    if (files.size > 0) {
      return true;
    }
  }
  return false;
};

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
   * Owner of every browser process. Rows lease theirs by `launchKey` (headless
   * launches may also be speculatively prewarmed during runtime startup) and at
   * most `pool.maxWorkers` headless ones are open at once.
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
  /** Wait for any in-flight per-project dev builds to settle. */
  waitForBuilds: () => Promise<void>;
};

export const resolveViewport = (
  viewport: BrowserViewport | undefined,
): ViewportSize => {
  if (typeof viewport === 'string') {
    const preset = resolveBrowserViewportPreset(viewport);
    if (preset) {
      return { ...preset };
    }
  } else if (
    viewport &&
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

  return { ...DEFAULT_BROWSER_VIEWPORT };
};

const applyDefaultWatchOptions = (
  rspackConfig: Rspack.Configuration,
  isWatchMode: boolean,
  config: InternalContext['normalizedConfig'],
  projectRoot: string,
) => {
  rspackConfig.watchOptions ??= {};

  if (!isWatchMode) {
    rspackConfig.incremental ??= false;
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
    writeToDisk: isDebug,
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

const PATH_SEPARATOR_SOURCE = String.raw`[\\/]`;
const WINDOWS_ABSOLUTE_PATH_SOURCE = String.raw`[A-Za-z]:[\\/]`;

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
    const { browser } = project.normalizedConfig;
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
        instanceName: entry.instanceName,
        reportedName: entry.name,
        headless,
        environmentName: project.environmentName,
        projectRoot: normalize(project.rootPath),
        screenshotFailures: entry.screenshotFailures,
        viewport: entry.viewport,
        expect: entry.expect,
        providerOptions: entry.providerOptions,
        ...(browser.commands === undefined
          ? {}
          : { commands: browser.commands }),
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

const generateManifestModule = ({
  manifestPath,
  entries,
  isWatchMode,
  enableCacheControl,
}: {
  manifestPath: string;
  entries: Array<
    Pick<BrowserProjectEntries, 'project' | 'setupFiles' | 'testFiles'>
  >;
  isWatchMode: boolean;
  enableCacheControl: boolean;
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

  // 2. Setup loaders and weak module IDs for each project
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

  lines.push('export const projectSetupModuleIds = {');
  for (const { project, setupFiles } of entries) {
    lines.push(`  ${JSON.stringify(project.name)}: [`);
    if (enableCacheControl) {
      for (const filePath of setupFiles) {
        const relativePath = toRelativeImport(filePath);
        lines.push(`    require.resolveWeak(${JSON.stringify(relativePath)}),`);
      }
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
      const emitContext = (
        contextVarName: string,
        regExp: RegExp,
        mode: 'lazy' | 'weak' = 'lazy',
      ): void => {
        lines.push(
          `const ${contextVarName} = import.meta.webpackContext(${JSON.stringify(projectRootPosix)}, {`,
        );
        lines.push('  recursive: true,');
        lines.push(`  regExp: ${regExp.toString()},`);
        if (excludeRegExp) {
          lines.push(`  exclude: ${excludeRegExp.toString()},`);
        }
        lines.push(`  mode: '${mode}',`);
        lines.push('});');
      };

      if (includeSource.length === 0) {
        emitContext(varName, includeRegExp);
        if (enableCacheControl) {
          emitContext(`${varName}_weak`, includeRegExp, 'weak');
          lines.push(
            `const ${varName}_resolve = (key) => { try { return ${varName}_weak.resolve(key); } catch { return undefined; } };`,
          );
        } else {
          lines.push(`const ${varName}_resolve = () => undefined;`);
        }
      } else {
        // In-source test files (`includeSource`) carry an
        // `if (import.meta.rstest)` block. The include context can't see them,
        // so a second context over the `includeSource` globs backs
        // host-scheduled loads, while `keys()` only unions the entry-probed
        // in-source files (the probe does not apply inside the bundle, so raw
        // source-context keys would execute never-probed files and fail with
        // "No test suites found"). The probed list can go stale until a
        // manifest refresh; scheduled-by-path loading never does.
        const sourceRegExp = globPatternsToRegExp(includeSource);
        emitContext(`${varName}_include`, includeRegExp);
        emitContext(`${varName}_source`, sourceRegExp);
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
        if (enableCacheControl) {
          emitContext(`${varName}_include_weak`, includeRegExp, 'weak');
          emitContext(`${varName}_source_weak`, sourceRegExp, 'weak');
          lines.push(
            `const ${varName}_resolve = (key) => { try { return ${varName}_includeKeys.has(key) ? ${varName}_include_weak.resolve(key) : ${varName}_source_weak.resolve(key); } catch { return undefined; } };`,
          );
        } else {
          lines.push(`const ${varName}_resolve = () => undefined;`);
        }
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
      if (enableCacheControl) {
        lines.push(`const ${varName}_ids = {`);
        for (const filePath of testFiles) {
          const key = toContextKey(filePath, projectRootPosix);
          const importPath = toRelativeImport(filePath);
          lines.push(
            `  ${JSON.stringify(key)}: require.resolveWeak(${JSON.stringify(importPath)}),`,
          );
        }
        lines.push('};');
        lines.push(`const ${varName}_resolve = (key) => ${varName}_ids[key];`);
      } else {
        lines.push(`const ${varName}_resolve = () => undefined;`);
      }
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
    lines.push(`    resolveTestModuleId: (key) => ${varName}_resolve(key),`);
    lines.push(
      `    projectRoot: ${JSON.stringify(normalize(project.rootPath))},`,
    );
    lines.push('  },');
  }
  lines.push('};');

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

const closeAllProjectServers = (
  servers: Iterable<BrowserProjectServer>,
): Promise<unknown> =>
  Promise.allSettled([...servers].map((server) => server.close()));

const MAX_OPEN_IN_EDITOR_BODY_BYTES = 16 * 1024;

const parseOpenInEditorTarget = (
  rawFile: string,
): { filePath: string; line?: number; column?: number } | null => {
  if (!rawFile || rawFile.startsWith('-')) return null;
  const match = /^(.*?)(?::(\d+)(?::(\d+))?)?$/.exec(rawFile);
  if (!match?.[1] || match[1].startsWith('-')) return null;
  const line = match[2] !== undefined ? Number(match[2]) : undefined;
  const column = match[3] !== undefined ? Number(match[3]) : undefined;
  if (
    (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) ||
    (column !== undefined && (!Number.isSafeInteger(column) || column < 1))
  ) {
    return null;
  }
  return { filePath: match[1], line, column };
};

const handleOpenInEditor = async (
  req: IncomingMessage,
  res: ServerResponse,
  rootPath: string,
  token: string,
): Promise<void> => {
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Allow', 'POST');
    res.end('Method Not Allowed');
    return;
  }
  const tokenHeader = req.headers['x-rstest-token'];
  if (
    typeof tokenHeader !== 'string' ||
    !isValidSessionToken(token, tokenHeader)
  ) {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_OPEN_IN_EDITOR_BODY_BYTES) {
        res.statusCode = 413;
        res.end('Payload Too Large');
        return;
      }
      chunks.push(buffer);
    }
  } catch {
    if (!res.writableEnded) {
      if (!res.headersSent) res.statusCode = 400;
      res.end('Request aborted');
    }
    return;
  }

  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    res.statusCode = 400;
    res.end('Invalid JSON payload');
    return;
  }

  const rawFile =
    body && typeof body === 'object' && 'file' in body
      ? (body as { file?: unknown }).file
      : undefined;
  const parsed =
    typeof rawFile === 'string' ? parseOpenInEditorTarget(rawFile) : null;
  if (!parsed) {
    res.statusCode = 400;
    res.end('Invalid file');
    return;
  }

  let safePath: string;
  try {
    safePath = await assertPathWithinRoot(
      parsed.filePath,
      rootPath,
      '/__open-in-editor',
    );
  } catch {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  const stats = await fs.stat(safePath).catch(() => null);
  if (!stats?.isFile()) {
    res.statusCode = stats ? 400 : 404;
    res.end(stats ? 'Target is not a file' : 'File not found');
    return;
  }

  try {
    await openEditor([
      {
        file: safePath,
        ...(parsed.line !== undefined ? { line: parsed.line } : {}),
        ...(parsed.column !== undefined ? { column: parsed.column } : {}),
      },
    ]);
    res.statusCode = 204;
    res.end();
  } catch (error) {
    if (isDebug) {
      logger.debug(`[Browser UI] Failed to open editor: ${String(error)}`);
    }
    res.statusCode = 500;
    res.end('Failed to open editor');
  }
};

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
  prewarmLaunchKeys,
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
  /**
   * Ordered unique headless launch keys to prewarm once `buildProjectServer`
   * has started Rspack's async compilation, so Playwright import and browser
   * process startup overlap `waitForBuilds` without delaying Rsbuild setup.
   * Ignored when `configOnly` is true.
   */
  prewarmLaunchKeys?: readonly string[];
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
    enableCacheControl: boolean;
  }> = [];

  // No browser launches at construction, so the config-only runtime shares it.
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
        origin: '',
        manifestPath: '',
      },
      launchSpecs,
      launchPool,
      tempDir,
      setContainerOptions,
      dispatchHandlers,
      projectEntries,
      watchState,
      waitForBuilds: async () => {},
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
    enableCacheControl: boolean;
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
        enableCacheControl: manifestModule.enableCacheControl,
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
      if (isDebug) {
        logger.debug(
          `[Browser UI] Failed to fetch container HTML from dev server: ${String(error)}`,
        );
      }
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
      if (isDebug) {
        logger.debug(
          `[Browser UI] Failed to proxy asset from dev server: ${String(error)}`,
        );
      }
      return false;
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

    const url = new URL(req.url, 'http://localhost');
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

  const hasHeadedLaunch = launchSpecs.some((spec) => !spec.headless);
  const wsToken = hasHeadedLaunch ? createSessionToken() : undefined;

  // ---- Build one isolated rsbuild instance + dev server per project ----
  const buildProjectServer = async (
    project: InternalProjectContext,
    isContainerServer: boolean,
  ): Promise<BrowserProjectServer> => {
    const manifestPath = join(
      tempDir,
      toSafeVarName(project.environmentName),
      VIRTUAL_MANIFEST_FILENAME,
    );
    const runnerEntryPath = resolveBrowserDistFile('client/runner.js');
    const enableHmr = shouldEnableBrowserHmr(isWatchMode, project);
    const enableCacheControl =
      context.command === 'list' ||
      (!enableHmr && project.normalizedConfig.isolate === false);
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
        enableCacheControl,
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
      enableCacheControl,
    });

    const rstestInternalAliases = {
      __rstest_virtual_browser_manifest__: manifestPath,
      ...staticRstestAliases,
    };

    // Keep Rsbuild's info/start/ready logs off stdout so structured reporters
    // (`json`, `md`) and `rstest list --json` stay parseable, while retaining
    // warnings on stderr for framework warning guards.
    if (isDebug) {
      RsbuildLogger.level = 'verbose';
    }

    const rsbuildInstance = await createRsbuild({
      callerName: 'rstest',
      rsbuildConfig: {
        root: context.rootPath,
        logLevel: isDebug ? undefined : 'warn',
        mode: 'development',
        server: {
          printUrls: false,
          // Playwright loads the bundles locally, often once per isolated context.
          compress: false,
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
                    rspack: (rspackConfig, { environment }) => {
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
                      if (isWatchMode) {
                        // Force watch-hostile optimizations off in browser
                        // watch mode: `concatenateModules` hides inner modules
                        // behind `<root>|<hash>` wrappers whose identities
                        // churn on structural edits, and `usedExports` mutates
                        // shared-module hashes on mid-session lazy activations.
                        rspackConfig.optimization = {
                          ...rspackConfig.optimization,
                          usedExports: false,
                          concatenateModules: false,
                        };
                      } else if (!environment.config.dev.writeToDisk) {
                        // Each browser project has its own server and fresh memfs.
                        rspackConfig.output.compareBeforeEmit ??= false;
                      }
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
                            let build = createDeferred<Error | undefined>();
                            compiler.hooks.watchRun.tap(
                              'rstest:browser-ready',
                              () => {
                                buildGeneration++;
                                const previous = build;
                                build = createDeferred<Error | undefined>();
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
                                } else {
                                  watchState.pendingFatalCompileError ??= error;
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
                runner: runnerEntryPath,
              };

              return merged;
            },
            // Execute after all other plugins to ensure rstest's entry config has the highest priority
            order: 'post',
          });
        },
      },
      {
        name: 'rstest:browser-server-config',
        enforce: 'post',
        setup(api) {
          api.modifyRsbuildConfig({
            order: 'post',
            handler(config) {
              // The host owns HTTP and process signals, so Rsbuild must not create its own server.
              // Pin in an `enforce: 'post'` plugin so even user post plugins cannot override it.
              // Normalize an empty host to localhost so Rsbuild port probing, HTTP listen,
              // and the headed WebSocket server bind the same loopback interface.
              config.server = { ...config.server, middlewareMode: true };
              if (config.server.host === '') {
                config.server.host = 'localhost';
              }
            },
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
              if (!watchState.hooksEnabled || !watchState.autoRun) {
                return;
              }
              logger.log(color.cyan('\nFile changed, re-running tests...\n'));
            });

            api.onAfterDevCompile(async ({ stats }) => {
              const compileStart = watchState.compileStartTimes.get(
                project.name,
              );
              const compileDuration =
                compileStart !== undefined
                  ? Date.now() - compileStart
                  : undefined;
              if (compileStart !== undefined) {
                watchState.compileStartTimes.delete(project.name);
              }

              // Read Rspack's live ModuleGraph synchronously before any `await`:
              // Rspack marks Watching idle before `done` callbacks settle, so
              // yielding first lets a concurrent `invalidate()` destroy this
              // compilation's Rust `CompilationId` and race `state` updates.
              let reachability: BrowserWatchReachability | undefined;
              if (stats) {
                const setupFiles = new Set<string>(
                  (getProjectEntry(project)?.setupFiles ?? []).map((file) =>
                    normalize(file),
                  ),
                );
                let state = watchState.invalidation.get(project.name);
                if (!state) {
                  state = {};
                  watchState.invalidation.set(project.name, state);
                }
                const compilations =
                  'stats' in stats
                    ? stats.stats.map((item) => item.compilation)
                    : [stats.compilation];
                reachability = collectBrowserWatchReachability({
                  compilations,
                  setupFiles,
                  manifestPath,
                  runnerEntryPath,
                  state,
                });
              }

              const hadBaseline = reachability
                ? !reachability.isInitialBaseline
                : false;

              // Only post-baseline compiles feed the pending rerun's build
              // phase (the initial build is the initial run's buildTime).
              // Parallel project compiles overlap; the longest one bounds the
              // rerun's build phase.
              if (
                compileDuration !== undefined &&
                watchState.autoRun &&
                (watchState.hooksEnabled || hadBaseline)
              ) {
                watchState.pendingBuildTimeMs = Math.max(
                  watchState.pendingBuildTimeMs,
                  compileDuration,
                );
                watchState.buildTimeGeneration++;
              }

              // Resolve affected test paths on disk only when reachability
              // found dirty paths or a global rerun (`setup` / `pre-entry`).
              if (
                reachability &&
                (reachability.rerunAll || reachability.reachedPathKeys.size > 0)
              ) {
                // This compiler only ever holds this project's entries; keep
                // test discovery unfiltered so interactive `p` filter changes
                // never drop untouched files from pending invalidation.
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
                const outcome = resolveAffectedBrowserTestFiles({
                  reachability,
                  entryTestFiles,
                });

                if (isDebug) {
                  if (outcome.rerunAll) {
                    logger.debug(
                      outcome.reason === 'pre-entry'
                        ? '[Watch] Pre-entry file changed, re-running all test files of the project'
                        : '[Watch] Setup file changed, re-running all test files of the project',
                    );
                  } else {
                    for (const affectedFile of outcome.affectedTestFiles) {
                      logger.debug(
                        `[Watch] Module dependency changed for test: ${affectedFile}`,
                      );
                    }
                  }
                }

                // Preserve affected files from any post-baseline compile —
                // including edits that land while the initial test run is still
                // executing before `hooksEnabled` flips on.
                if (
                  outcome.affectedTestFiles.length > 0 &&
                  watchState.autoRun
                ) {
                  const pending =
                    watchState.pendingAffectedTestFiles.get(project.name) ??
                    new Set<string>();
                  for (const file of outcome.affectedTestFiles) {
                    pending.add(file);
                  }
                  watchState.pendingAffectedTestFiles.set(
                    project.name,
                    pending,
                  );
                  if (isDebug) {
                    logger.debug(
                      `[Watch] Affected test files: ${outcome.affectedTestFiles.join(', ')}`,
                    );
                  }
                }
              }

              if (!watchState.hooksEnabled || !watchState.autoRun) {
                if (
                  !watchState.hooksEnabled &&
                  hadBaseline &&
                  watchState.autoRun
                ) {
                  watchState.hasPendingInitialRunCompile = true;
                }
                return;
              }

              // This plugin outlives controller entries, so dispatch through
              // the current trigger. The dev server keeps its filesystem watcher
              // detached until this hook settles, and dispatch may wait for an
              // active cycle to interrupt, so hand it off without holding the
              // hook open.
              void watchState.triggerRerun?.().catch((error: unknown) => {
                watchState.signalFatalCompile?.(toError(error));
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
        origin: '',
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
    const devServer = await rsbuildInstance.createDevServer({
      getPortSilently: true,
    });
    // Remove Rsbuild's built-in unauthenticated `/__open-in-editor` middleware
    // (which runs after `server.base` stripping).
    devServer.middlewares.stack = devServer.middlewares.stack.filter(
      (layer) => layer.route.toLowerCase() !== '/__open-in-editor',
    );
    const server = createServer((req, res) => {
      const pathname = req.url?.split('?', 1)[0]?.toLowerCase();
      if (
        pathname === '/__open-in-editor' ||
        pathname?.startsWith('/__open-in-editor/')
      ) {
        if (
          isContainerServer &&
          hasHeadedLaunch &&
          wsToken &&
          pathname === '/__open-in-editor'
        ) {
          void handleOpenInEditor(req, res, context.rootPath, wsToken).catch(
            (error) => {
              logger.debug(
                `[Browser UI] /__open-in-editor request failed: ${String(error)}`,
              );
              if (!res.writableEnded) {
                if (!res.headersSent) res.statusCode = 500;
                res.end('Internal Server Error');
              }
            },
          );
          return;
        }
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      devServer.middlewares(req, res);
    });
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

    if (isDebug) {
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

    devServer.middlewares.use(
      (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        if (!req.url) {
          next();
          return;
        }
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname === '/runner.html') {
          res.setHeader('Content-Type', 'text/html');
          res.end(htmlTemplate);
          return;
        }
        next();
      },
    );

    const host = rsbuildInstance.getNormalizedConfig().server.host;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(devServer.port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Browser dev server is not listening on a TCP port.');
      }
      const origin = resolveBrowserServerOrigin({
        host,
        boundAddress: address.address,
        port: address.port,
      });
      devServer.connectWebSocket({ server });
      await devServer.afterListen();
      return {
        projectName: project.name,
        environmentName: project.environmentName,
        rsbuildInstance,
        close,
        origin,
        manifestPath,
      };
    } catch (error) {
      await close();
      throw error;
    }
  };

  // Build each project's server sequentially. Servers must bind ports one at a
  // time: projects may share a configured port and rely on strictPort:false
  // bumping to the next free one, which races under concurrent listen().
  const projectServers = new Map<string, BrowserProjectServer>();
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

  let wss: WebSocketServer | undefined;
  let wsPort: number | undefined;
  // Launch failures are never awaited here: a speculative prewarm failure is
  // silently cleared from the pool so the error still surfaces from the lane
  // that actually acquires the browser.
  try {
    // Prewarm headless browsers only after `buildProjectServer` has started
    // Rspack's native compilation threads, so `import('playwright')` on Node's
    // main thread and Chromium process startup overlap `waitForBuilds` rather
    // than blocking Rsbuild init. The catch below awaits `launchPool.closeAll()`
    // so compile or WSS failures never leak prewarmed processes.
    if (prewarmLaunchKeys) {
      for (const key of prewarmLaunchKeys) {
        launchPool.prewarm(key);
      }
    }
    if (hasHeadedLaunch && wsToken) {
      const containerServerHost =
        containerServer.rsbuildInstance.getNormalizedConfig().server.host;
      wss = new WebSocketServer({
        host: containerServerHost,
        port: 0,
        verifyClient: ({ req }: { req: IncomingMessage }) => {
          if (!req.url) return false;
          try {
            const tokens = new URL(
              req.url,
              'http://localhost',
            ).searchParams.getAll('token');
            return (
              tokens.length === 1 && isValidSessionToken(wsToken, tokens[0])
            );
          } catch {
            return false;
          }
        },
      });
      await new Promise<void>((resolve, reject) => {
        wss!.once('listening', resolve);
        wss!.once('error', reject);
      });
      wsPort = (wss.address() as AddressInfo).port;
      if (isDebug) {
        logger.debug(`[Browser UI] WebSocket server started on port ${wsPort}`);
      }
    }

    const waitForAllBuilds = async (): Promise<void> => {
      let generation: number;
      do {
        generation = buildGeneration;
        await Promise.all(waitForBuilds.map((waitForBuild) => waitForBuild()));
        // A finished project can rebuild while another project is still starting.
      } while (generation !== buildGeneration);
    };
    await waitForAllBuilds();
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
      waitForBuilds: waitForAllBuilds,
    };
  } catch (error) {
    await Promise.allSettled([
      launchPool.closeAll(),
      closeAllProjectServers(projectServers.values()),
      ...(wss ? [closeWebSocketServer(wss)] : []),
    ]);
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
