import type { SnapshotUpdateState } from '@vitest/snapshot';
import type { BrowserProvider } from '../utils/constants';
import type {
  BrowserExpectConfig,
  BrowserModeConfig,
  BrowserName,
  BrowserViewport,
} from './config';
import type { InternalProjectContext } from './core';
import type { RawCoverageResolveOptions } from './coverage';
import type { GetSourcemap, SourceMapInput } from './reporter';
import type { TestFileResult, TestResult } from './testSuite';
import type { MaybePromise } from './utils';
import type { TraceEvent } from '../utils/trace';

type BrowserCommandProviderDefaultHandles = {
  readonly page: unknown;
  readonly context: unknown;
  readonly root: unknown;
  readonly frame: () => Promise<unknown>;
};

type BrowserCommandProviderHandleOverrides<THandles> = {
  readonly name?: never;
} & Partial<BrowserCommandProviderDefaultHandles> &
  Record<
    Exclude<keyof THandles, keyof BrowserCommandProviderDefaultHandles>,
    never
  >;

/**
 * Provider-owned runtime handles exposed on {@link BrowserCommandContext.provider}.
 *
 * `@rstest/core` keeps provider handle types opaque (`unknown`) so it carries
 * no dependency on Playwright. Pass narrowed handle types via `THandles` (or
 * `BrowserCommandContext<THandles>`) using imports from `'playwright'`.
 * `THandles` is a user-supplied type annotation (not runtime-checked); narrow
 * `root` as `Page | FrameLocator` rather than `Page` alone so commands stay
 * valid in both headless and headed modes.
 *
 * @example
 * ```ts
 * import type { BrowserCommand, BrowserCommandContext } from '@rstest/core';
 * import type { BrowserContext, Frame, FrameLocator, Page } from 'playwright';
 *
 * type PwContext = BrowserCommandContext<{
 *   page: Page;
 *   context: BrowserContext;
 *   root: Page | FrameLocator;
 *   frame: () => Promise<Frame>;
 * }>;
 *
 * export const myCommands = {
 *   async emulateMedia(ctx: PwContext, reducedMotion: 'reduce' | 'no-preference') {
 *     await ctx.provider.page.emulateMedia({ reducedMotion });
 *   },
 * } satisfies Record<string, BrowserCommand<PwContext>>;
 * ```
 *
 * @see https://rstest.rs/api/runtime-api/browser-mode/commands
 */
export type BrowserCommandProvider<
  THandles extends BrowserCommandProviderHandleOverrides<THandles> = Record<
    never,
    never
  >,
> = {
  /** Name of the active browser provider (`'playwright'`). */
  readonly name: BrowserProvider;
  /**
   * Playwright `Page` for page-level APIs (`emulateMedia`, routing, input, CDP).
   * In headed Browser UI mode `page` is the outer UI container — use `root` for
   * test DOM queries and `await frame()` for test document evaluation. Avoid
   * calling `page.goto()` or `page.close()`. Tests in a file share the same
   * `Page` and `BrowserContext`; restore mutated state via `onTestFinished` or
   * `afterEach`. Narrow with `import type { Page } from 'playwright'`.
   */
  readonly page: [THandles] extends [{ readonly page: infer TPage }]
    ? TPage
    : unknown;
  /**
   * Playwright `BrowserContext` for permissions, cookies, storage, and
   * `newCDPSession`. Shared across tests in the same file; restore mutations
   * via `onTestFinished` or `afterEach`. Narrow with
   * `import type { BrowserContext } from 'playwright'`.
   */
  readonly context: [THandles] extends [{ readonly context: infer TContext }]
    ? TContext
    : unknown;
  /**
   * Unified selector root (`Page | FrameLocator`) across headless (top-level
   * page) and headed (UI iframe) runs. Use `root` instead of `iframe`, and
   * narrow as `Page | FrameLocator` (not `Page` alone) so commands work in both
   * modes. Narrow with `import type { FrameLocator, Page } from 'playwright'`.
   */
  readonly root: [THandles] extends [{ readonly root: infer TRoot }]
    ? TRoot
    : unknown;
  /**
   * Async getter returning the Playwright `Frame` hosting the current test
   * document. Narrow with `import type { Frame } from 'playwright'`.
   */
  readonly frame: [THandles] extends [{ readonly frame: infer TFrame }]
    ? TFrame
    : () => Promise<unknown>;
};

/**
 * Host-side execution context passed as the first argument to every custom
 * command configured in `browser.commands`.
 *
 * Tests within the same file share the same Playwright `Page` and
 * `BrowserContext`; restore mutated browser state via `onTestFinished` or
 * `afterEach`.
 *
 * @see https://rstest.rs/api/runtime-api/browser-mode/commands
 */
export type BrowserCommandContext<
  TProviderHandles extends
    BrowserCommandProviderHandleOverrides<TProviderHandles> = Record<
    never,
    never
  >,
> = {
  /** Name of the project that owns the running test file. */
  readonly projectName: string;
  /** Absolute root path of the project that owns the running test file. */
  readonly projectRoot: string;
  /**
   * Effective browser instance name (`browser.instances[].name`, or
   * `browserName` when `name` is omitted).
   */
  readonly instanceName: string;
  /** Active browser engine name. */
  readonly browserName: BrowserName;
  /** Absolute path of the currently executing test file. */
  readonly testPath: string;
  /** Whether the active browser instance is running headless. */
  readonly headless: boolean;
  /**
   * Active browser provider runtime handles (`{ name, page, context, root, frame }`
   * for Playwright). See {@link BrowserCommandProvider} for narrowing with
   * types imported from `'playwright'`.
   */
  readonly provider: BrowserCommandProvider<TProviderHandles>;
};

/**
 * A host-side Node command callable from browser tests via
 * `import { commands } from '@rstest/browser'`.
 *
 * Arguments and return values are transmitted as standard JSON values (and
 * `undefined` for `void` commands); encode binary values such as `Buffer` as
 * base64 strings before returning them. Use
 * `satisfies Record<string, BrowserCommand<PwContext>>` when defining a
 * standalone command object so `InferBrowserCommands<typeof myCommands>` keeps
 * exact per-command signatures.
 *
 * @see https://rstest.rs/api/runtime-api/browser-mode/commands
 */
export type BrowserCommand<
  TContext extends BrowserCommandContext = BrowserCommandContext,
  TArgs extends readonly unknown[] = readonly unknown[],
  TResult = unknown,
> = {
  // Method syntax allows narrowed `BrowserCommandContext<THandles>` commands
  // to stay assignable under `strictFunctionTypes`.
  invoke(ctx: TContext, ...args: TArgs): MaybePromise<TResult>;
}['invoke'];

/**
 * One browser instance inside `browser.instances`: a browser plus its
 * per-browser overrides.
 *
 * Only runtime-effective fields are overridable per browser: every browser of a
 * project shares one build and one dev server, so build-scoped options
 * (`enabled`, `provider`, `port`, `strictPort`) stay on the project-level
 * `browser` config and are inherited untouched by each instance.
 */
export type BrowserInstanceConfig = {
  /**
   * Optional custom name for this instance within the project. Required when
   * configuring multiple instances of the same `browserName` (for example,
   * desktop and mobile Chromium).
   * @default `browserName`.
   */
  name?: string;
  /** Required: the browser this instance runs on. */
  browserName: BrowserName;
  /** @default project `browser.headless` (which defaults to `true` in CI). */
  headless?: boolean;
  /** @default project `browser.viewport` (which defaults to `{ width: 1280, height: 720 }`). */
  viewport?: BrowserViewport;
  /** @default project `browser.screenshotFailures`. */
  screenshotFailures?: BrowserModeConfig['screenshotFailures'];
  /**
   * Assertion defaults for this browser. Plain objects deep-merge over the
   * project-level `browser.expect`, while functions (such as
   * `resolveScreenshotPath`) replace as leaves.
   * @default project `browser.expect`.
   */
  expect?: BrowserExpectConfig;
  /**
   * Provider-specific options for this browser. Plain objects deep-merge over
   * the project-level `providerOptions` (for example, setting `launch.channel`
   * preserves project-level `launch.slowMo`), while arrays, functions, and
   * class instances replace as leaves.
   */
  providerOptions?: Record<string, unknown>;
};

export interface BrowserSourcemapResolutionResult {
  handled: boolean;
  sourcemap: SourceMapInput | null;
}

export type ResolveBrowserSourcemap = (
  sourcePath: string,
) => Promise<BrowserSourcemapResolutionResult>;

/**
 * Options for running browser tests.
 */
export interface BrowserTestRunOptions {
  /**
   * The explicit browser-project subset the executor was constructed with (plan
   * output). The host keeps a stable reference to this instead of re-deriving
   * `browser.enabled` projects from `context.projects` (which planning mutates).
   */
  projects?: InternalProjectContext[];
  /**
   * Pre-calculated sharded entries for browser projects.
   * If provided, the browser controller will use these instead of collecting its own.
   * Key is project environmentName.
   */
  shardedEntries?: Map<string, { entries: Record<string, string> }>;
  /**
   * Treat the provided sharded entries as the authoritative core run plan.
   * Mixed node+browser runs set this so Browser Mode does not recompute a
   * different global shard after config hooks have run.
   */
  freezeShardedEntries?: boolean;
  /**
   * Only initialize Browser Mode config hooks and refresh test files, without
   * launching the browser provider to collect test declarations.
   */
  filesOnly?: boolean;
  /**
   * Treat an empty browser result as a no-op instead of a run failure.
   * Used by mixed node+browser planning, where Browser Mode hooks may add
   * entries after the node-side plan initially saw an empty browser project.
   */
  allowEmptyRun?: boolean;
  /**
   * Browser project environments whose `modifyRstestConfig` hooks already
   * applied this run. Shared across the discovery boot and the real run so
   * hooks stay single-shot.
   */
  appliedModifyRstestConfigEnvironments?: Set<string>;
  /**
   * When set, the browser host emits Perfetto trace events to this callback
   * (per-file `tests` slices + suite/case slices). Only invoked when the
   * caller has `--trace` enabled.
   */
  onTraceEvents?: (events: TraceEvent[]) => void;
  /**
   * Post-globalSetup env change-set from the core pre-cycle stage. The host
   * merges it into the browser runtime env store between the static base
   * (`NODE_ENV`/`RSTEST`) and the user `test.env` config.
   */
  env?: Record<string, string | undefined>;
  /**
   * The cycle's snapshot update state (`ExecutorRunCycleOptions.updateSnapshot`
   * carrier). Absent only on the config-hook discovery boot, which runs no
   * tests; the host falls back to reading `context.snapshotManager.options`
   * there.
   */
  updateSnapshot?: SnapshotUpdateState;
}

/**
 * Options for collecting browser tests without running them (`rstest list` and
 * `TestExecutor.collect`). Single definition for the core↔browser boundary —
 * the `@rstest/browser` public wrapper and the host implementation share it.
 */
export type ListBrowserTestsOptions = Pick<
  BrowserTestRunOptions,
  | 'shardedEntries'
  | 'freezeShardedEntries'
  | 'filesOnly'
  | 'projects'
  | 'appliedModifyRstestConfigEnvironments'
  | 'env'
>;

/**
 * Result from running browser tests.
 */
export interface BrowserTestRunResult {
  /** Test file results */
  results: TestFileResult[];
  /** Individual test case results */
  testResults: TestResult[];
  /** Duration information */
  duration: {
    totalTime: number;
    buildTime: number;
    testTime: number;
  };
  /** Whether the test run had failures */
  hasFailure: boolean;
  /** Raw coverage batches collected by a browser provider. */
  rawCoverage?: unknown[];
  /** Resources shared by browser raw coverage batches. */
  loadAssetFiles?: RawCoverageResolveOptions['loadAssetFiles'];
  loadSourceMaps?: RawCoverageResolveOptions['loadSourceMaps'];
  /** Errors that occurred before/outside test execution (e.g., browser launch failure) */
  unhandledErrors?: Error[];
  /** See `ExecutorCycleOutcome.failure`, which this is projected into. */
  failure?: 'fatal';
  /** Source map resolver used when reporter output is unified in core */
  getSourcemap?: GetSourcemap;
  /** Route-aware source map resolver used by core unified reporter flow */
  resolveSourcemap?: ResolveBrowserSourcemap;
  /** Deferred cleanup hook for unified reporter mode */
  close?: () => Promise<void>;
}
