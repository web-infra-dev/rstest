import type {
  BrowserCommand,
  BrowserExpectConfig,
  BrowserInstanceConfig,
} from '@rstest/core';
import type {
  BrowserViewport,
  BrowserName,
  SerializedError,
} from '@rstest/core/internal/browser';
export type {
  BrowserName,
  BrowserViewport,
} from '@rstest/core/internal/browser';
import type {
  BrowserRuntimeConfig,
  RawTestFileResult,
  RawTestInfo,
  RawTestResult,
} from '@rstest/core/internal/browser-runtime';
import type { SnapshotUpdateState } from '@vitest/snapshot';
import type { ViewportSize } from './viewport';

export type {
  BrowserLocatorIR,
  BrowserRpcRequest,
  SnapshotRpcCall,
  SnapshotRpcMethod,
  SnapshotRpcMethodArgs,
  SnapshotRpcMethodResult,
  SnapshotRpcRequest,
} from './rpcProtocol';
export { validateBrowserRpcRequest } from './rpcProtocol';
export { DEFAULT_BROWSER_VIEWPORT } from './viewport';

export const DISPATCH_MESSAGE_TYPE = '__rstest_dispatch__';
export const DISPATCH_RESPONSE_TYPE = '__rstest_dispatch_response__';
export const DISPATCH_RPC_BRIDGE_NAME = '__rstest_dispatch_rpc__';
export const DISPATCH_RPC_REQUEST_TYPE = 'dispatch-rpc-request';
export const RSTEST_CONFIG_MESSAGE_TYPE = 'RSTEST_CONFIG';
export const RSTEST_VIEWPORT_EVENT = 'rstest:viewport';

// Each headed UI window renders one project/browser pair, so a test path identifies its frame.
export type BrowserViewportChange = {
  testPath: string;
  viewport?: ViewportSize;
};
export const NO_RPC_TIMEOUT = -1;

export const DISPATCH_NAMESPACE_RUNNER = 'runner';
export const DISPATCH_NAMESPACE_BROWSER = 'browser';
export const DISPATCH_NAMESPACE_COMMANDS = 'commands';
export const DISPATCH_NAMESPACE_FILE_CLEANUP = 'file-cleanup';
export const DISPATCH_NAMESPACE_SNAPSHOT = 'snapshot';
export const DISPATCH_METHOD_RPC = 'rpc';
export const SCREENSHOT_MISMATCH_ERROR_NAME = 'ScreenshotMismatchError';

/**
 * Property names disallowed as custom command names because they collide with
 * Promise/thenable checks, JSON serialization, or `Object.prototype`.
 */
export const RESERVED_BROWSER_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'then',
  'toJSON',
  ...Object.getOwnPropertyNames(Object.prototype),
]);

export type CommandDispatchInvokeArgs = {
  name: string;
  /** Standard JSON-encoded argument tuple so headless and headed transports match. */
  argsJson: string;
  testPath: string;
  projectName: string;
  instanceName?: string;
};

export type CommandDispatchInvokeResult = {
  /** Standard JSON-encoded return value; omitted when the command resolves to `undefined`. */
  valueJson?: string;
};

type SerializedRuntimeConfig = BrowserRuntimeConfig;

/**
 * The `file:` task id core's runner assigns a file. Kept as a dependency-free
 * copy so host and runner surfaces share it without importing core runtime
 * internals.
 */
export const getFileTaskId = (testPath: string): string => `file:${testPath}`;

/**
 * One `(project, instance)` runtime row. `BrowserHostConfig.projects` and the
 * scheduler's task list are keyed by this pair: every instance of a project
 * shares the project's build, dev server and runtime config (it is
 * browser-agnostic), while `screenshotFailures` / `viewport` come from the
 * per-instance entry and `launchKey` names which Playwright launch the row
 * runs on.
 */
export type BrowserProjectRuntime = {
  /** The project the row builds and serves under. */
  name: string;
  browserName: BrowserName;
  /**
   * Effective per-project instance name (`browser.instances[].name`, or
   * `browserName` when `name` is omitted). Unique within a project.
   */
  instanceName: string;
  /**
   * The project name the row reports to core under (core's resolved instance
   * project name): every payload core receives from this row carries it as
   * `project` and no browser, so core and reporters see each row as its own
   * project.
   */
  reportedName: string;
  /**
   * The resolved launch's headless value (entry config, with the list
   * collect's `forceHeadless` applied), so run/list partitioning and the
   * container's headed-only row set derive from the row itself.
   */
  headless: boolean;
  environmentName: string;
  projectRoot: string;
  screenshotFailures: NonNullable<BrowserInstanceConfig['screenshotFailures']>;
  /** Host-only resolved per-entry `expect` (screenshot matcher config). */
  expect?: BrowserExpectConfig;
  runtimeConfig: SerializedRuntimeConfig;
  viewport?: BrowserViewport;
  /**
   * Host-only resolved per-entry provider options (launch + context) for
   * `newContext`. Opaque and possibly non-serializable: it never crosses to the
   * browser, so everything that serializes a row goes through `toWireRow`.
   */
  providerOptions: Record<string, unknown>;
  /**
   * Host-only custom browser commands configured on the project. Functions
   * never cross to the browser, so `toWireRow` strips this field.
   */
  commands?: Record<string, BrowserCommand>;
  /** Which launched browser this row runs on (see `BrowserRuntime.browsers`). */
  launchKey: string;
};

/** Only the host needs provider options, commands, and the screenshot cleanup policy. */
export type BrowserProjectWireRow = Omit<
  BrowserProjectRuntime,
  'providerOptions' | 'screenshotFailures' | 'commands'
> & { screenshotFailures: boolean };

export const toWireRow = ({
  providerOptions: _providerOptions,
  commands: _commands,
  screenshotFailures,
  ...wire
}: BrowserProjectRuntime): BrowserProjectWireRow => ({
  ...wire,
  screenshotFailures: Boolean(screenshotFailures),
});

/**
 * Test file info with associated project name, and (once scheduled) the
 * instance it runs on. Host planning stays keyed by `(project, testPath)`; the
 * instance dimension is added when the work list is expanded for scheduling.
 */
export type TestFileInfo = {
  testPath: string;
  projectName: string;
  instanceName?: string;
};

export type FileCleanupDispatchMethod =
  'start' | 'end' | 'worker-start' | 'worker-end';

export type FileCleanupDispatchPayload = {
  projectName: string;
  /** Owning instance of the running file; absent only on collect paths. */
  instanceName?: string;
  result?: RawTestFileResult;
  runId?: string;
  testPath: string;
};

/**
 * The committed test-file set plus its monotonic version. The version is what
 * the container acks once every iframe for that set exists in the DOM, so both
 * halves must travel together — a set without its version cannot be acked.
 */
export type VersionedTestFileSet = {
  files: TestFileInfo[];
  version: number;
};

/**
 * Execution mode for browser tests.
 * - 'run': Execute tests and report results (default)
 * - 'collect': Only collect test metadata without running
 */
type BrowserExecutionMode = 'run' | 'collect';

/**
 * Wire shape of a `log` client message payload. The host receives this and maps
 * it onto core's {@link UserConsoleLog} (notably `level` → `name`); that mapper
 * (`hostController.ts` `handleLog`) annotates its result as `UserConsoleLog`, so
 * the map→core direction is compiler-checked. Owning the wire shape here as one
 * named type keeps the host's input type from drifting away from the producer.
 */
export type BrowserLogPayload = {
  level: 'log' | 'warn' | 'error' | 'info' | 'debug';
  content: string;
  /**
   * Owning project, resolved by the client from its manifest. The host must
   * not re-derive it from `testPath` — concurrent projects can run the same
   * file, so a path-keyed lookup can attribute the log to the wrong project.
   */
  projectName: string;
  /**
   * Owning instance, stamped by the client from the page options. The host must
   * not re-derive it — several instances of one project run the same file.
   */
  instanceName?: string;
  taskId?: string;
  taskName?: string;
  taskParentNames?: string[];
  taskType?: 'file' | 'suite' | 'case';
  testPath: string;
  type: 'stdout' | 'stderr';
  trace?: string;
};

export type BrowserHostConfig = {
  rootPath: string;
  projects: BrowserProjectWireRow[];
  snapshot: {
    updateSnapshot: SnapshotUpdateState;
  };
  testFile?: string; // Optional: if provided, only run this specific test file
  /** Project identity for the currently loaded runner page. */
  projectName?: string;
  /**
   * Instance identity for the currently loaded runner page. Runner documents
   * resolve their `(project, instance)` runtime row through this plus
   * `projectName`; absent only on documents that never got per-page options
   * (collect pages), where name-only lookup is unambiguous enough.
   */
  instanceName?: string;
  /** Test files assigned to one browser worker session. */
  testFiles?: string[];
  /**
   * The run identity this document executes under — the runner's SOLE identity
   * source, adopted once at boot and stamped on every outbound message. Headed:
   * the container confers its frame's current lease over the config handshake
   * (so even an HMR full reload boots with the run the host is awaiting NOW).
   * Headless: injected host-side as `${run.token}:${session.id}`. Never
   * derivable from the URL.
   */
  runId?: string;
  /**
   * Base URL for runner (iframe) pages. Container origin; used as a fallback
   * when a project has no entry in `projectRunnerUrls`.
   */
  runnerUrl?: string;
  /**
   * Per-project runner origin base URLs, keyed by project name. Each browser
   * project runs on its own dev server, so the container must load each test
   * file's iframe from that project's own origin.
   */
  projectRunnerUrls?: Record<string, string>;
  /**
   * WebSocket port for container RPC (headed container only).
   */
  wsPort?: number;
  /**
   * Session auth token for container WebSocket RPC and `/__open-in-editor`
   * (headed container only).
   */
  wsToken?: string;
  /**
   * Container identity for headed mode. Each headed `(project, browser)` row
   * opens its own container window, so the UI tags its WebSocket URL with this
   * id to bind to its dedicated host-side RPC session.
   */
  containerId?: string;
  /**
   * Execution mode. Defaults to 'run'.
   */
  mode?: BrowserExecutionMode;
  /**
   * Debug mode. When true, enables verbose logging in browser.
   */
  debug?: boolean;
  /** Timeout for RPC operations in milliseconds; negative values disable it. */
  rpcTimeout?: number;
};

export const RSTEST_BROWSER_CACHE_CLEANERS_KEY =
  '@rstest/browser/cache-cleaners';

/**
 * The wrapper every runner document posts over `postMessage` / the headless
 * bridge. Identity rides BESIDE the payload, never inside it: `message`
 * payloads reach core reporting (`RunnerEventSink`, `BlobReporter`) as-is, so a
 * transport identity spread into them would leak a nondeterministic UUID into
 * reporter output. `runId` is the identity the document was granted at boot
 * (headed: the container's config handshake; headless: the injected inline
 * options) — never re-derived from the URL or the frame. Absent only for a
 * document that was never granted one; the headed host drops such messages.
 */
export type RunnerEnvelope = {
  runId?: string;
  message: BrowserClientMessage;
};

export type BrowserClientMessage =
  | { type: 'ready' }
  | {
      type: 'file-start';
      payload: {
        testPath: string;
        projectName: string;
        /**
         * Owning instance, from the page options; absent only on collect pages.
         */
        instanceName?: string;
      };
    }
  | { type: 'case-result'; payload: RawTestResult }
  | { type: 'file-complete'; payload: RawTestFileResult }
  | { type: 'log'; payload: BrowserLogPayload }
  | {
      type: 'fatal';
      payload: { message: string; stack?: string; cause?: SerializedError };
    }
  | { type: 'complete' }
  // Collect mode messages
  | {
      type: 'collect-result';
      payload: { testPath: string; project: string; tests: RawTestInfo[] };
    }
  | { type: 'collect-complete' }
  // Unified RPC envelope for all runner -> container/host capability calls.
  // Snapshot already uses this path via namespace "snapshot". Future PR #948
  // capabilities can add new namespaces instead of adding new message types.
  | {
      type: typeof DISPATCH_RPC_REQUEST_TYPE;
      payload: BrowserDispatchRequest;
    };

/**
 * Lifecycle methods the runner emits via `dispatchRunnerLifecycle()` as
 * dispatch-rpc-requests on the `runner` namespace (as opposed to the
 * {@link BrowserClientMessage} types it `send()`s). The runner client imports
 * this instead of redeclaring the list, so the emit site cannot drift from the
 * host router.
 */
export type RunnerLifecycleMethod =
  'file-ready' | 'suite-start' | 'suite-result' | 'case-start';

/**
 * {@link BrowserClientMessage} types that are forwarded to the `runner`
 * namespace (by message `type`) rather than handled at the transport layer.
 * `Extract` keeps this a checked subset of the message union. `ready` and
 * `complete` are deliberately absent: they still arrive, but their only job
 * is done at the dispatch gate and the router ignores them silently.
 */
type RunnerMessageMethod = Extract<
  BrowserClientMessage['type'],
  'file-start' | 'case-result' | 'file-complete' | 'log' | 'fatal'
>;

/**
 * Single source of truth for every method handled by the `runner` dispatch
 * namespace. The host handler table is keyed by this union (a missing key is a
 * compile error), so adding a runner method here forces a matching handler and
 * cannot silently no-op at runtime.
 */
export type RunnerDispatchMethod = RunnerLifecycleMethod | RunnerMessageMethod;

/**
 * Transport-agnostic envelope used by host routing.
 * `namespace + method + args + target` describes an operation independent of
 * the underlying message channel, and `runToken` provides run-level isolation.
 */
export type BrowserDispatchRequest = {
  requestId: string;
  // Optional so headed/container paths can adopt the same envelope even when
  // run-token isolation is only enforced in headless scheduling today.
  runToken?: number;
  /**
   * Headed run identity, stamped by the runner's dispatch transport from the
   * identity its document adopted at boot. The headed host accepts a request
   * iff this names a live run; headless keeps using the host-injected
   * `runToken` instead (`runToken` is the CYCLE generation, `runId` is the
   * RUN identity — they are not interchangeable).
   */
  runId?: string;
  namespace: string;
  method: string;
  args?: unknown;
  // Routing reads `namespace`, `method`, `runToken`, and `target.sessionId`
  // (see dispatchRouter.ts / dispatchBrowserRpcRequest). `target.testFile` and
  // `target.projectName` are carried for diagnostics / forward-compatibility and
  // are NOT consulted for routing today — adding a routing-relevant field here
  // means wiring a reader on the host side, which structural typing won't force.
  target?: {
    testFile?: string;
    sessionId?: string;
    projectName?: string;
    instanceName?: string;
  };
};

export type BrowserScreenshotConfig = NonNullable<
  BrowserExpectConfig['toMatchScreenshot']
>;

export type ScreenshotMatchOptions = NonNullable<
  BrowserScreenshotConfig['comparatorOptions']
> &
  Omit<
    BrowserScreenshotConfig,
    'comparatorOptions' | 'screenshotDirectory' | 'resolveScreenshotPath'
  >;

/** Base64-encoded PNGs captured by one headed screenshot assertion. */
export type ScreenshotComparison = {
  /** Present when the originals can share a pixel-aligned comparison. */
  sharedSize?: { width: number; height: number };
  regions?: string;
  diff: string;
  reference: string;
  actual: string;
};

/**
 * Dispatch response envelope.
 * `stale: true` signals a safe drop from an older run generation, not a failure.
 */
export type BrowserDispatchResponse = {
  requestId: string;
  runToken?: number;
  result?: unknown;
  error?: string;
  errorName?: string;
  screenshotComparison?: ScreenshotComparison;
  screenshotComparisonId?: string;
  stale?: boolean;
};

export type BrowserDispatchHandler = (
  request: BrowserDispatchRequest,
) => Promise<unknown>;

/**
 * RPC methods exposed by the host (server) to the container (client).
 * Runner lifecycle events (file-start, case-result, file-complete, log,
 * fatal, ...) do NOT get dedicated methods: the container relays every runner
 * message as a `dispatch` request on the `runner` namespace, stamped with the
 * envelope's run identity, so the host has exactly one inbound gate.
 */
export type HostRpcMethods = {
  rerunTest: (testFile: string, testNamePattern?: string) => Promise<void>;
  getTestFiles: () => Promise<VersionedTestFileSet>;
  /**
   * The container committed the frame set for this version — every iframe for
   * the set exists in the DOM. Versions are monotonic, so a stale ack can
   * never satisfy a newer wait (a content signature could ABA back to a
   * previously-acked value; a counter cannot).
   */
  onFrameSetReady: (version: number) => Promise<void>;
  dispatch: (
    request: BrowserDispatchRequest,
  ) => Promise<BrowserDispatchResponse>;
};

/** RPC methods exposed by the container (client) to the host (server) */
export type ContainerRpcMethods = {
  onTestFileUpdate: (
    testFiles: TestFileInfo[],
    version: number,
  ) => void | Promise<void>;
  /**
   * Grant `runId` (host-minted, already registered host-side) to this file's
   * frame and navigate it. Identity travels IN — the container never mints or
   * echoes identity back.
   */
  reloadTestFile: (
    testFile: string,
    runId: string,
    testNamePattern?: string,
  ) => Promise<void>;
  /**
   * Replace the container's copy of the host config so runner iframes loaded
   * from now on receive fresh values (e.g. the 'u' shortcut flipping
   * `snapshot.updateSnapshot` between watch reruns).
   */
  onHostConfigUpdate: (config: BrowserHostConfig) => void | Promise<void>;
  /**
   * Mark test files as skipped without reloading their iframes (e.g. when a
   * run reaches the `bail` limit and drains the remaining files host-side).
   */
  onTestFilesSkipped: (testFiles: string[]) => void | Promise<void>;
  /**
   * Release active iframe leases for cancelled test files so their runner
   * documents unmount immediately and stop timers or network requests.
   */
  onTestFilesCancelled: (testFiles: string[]) => void | Promise<void>;
};
