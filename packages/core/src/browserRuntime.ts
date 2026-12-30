/**
 * Browser runtime exports for @rstest/browser client code.
 * This module only exports APIs that can run in the browser environment,
 * without any Node.js or build tool dependencies.
 *
 * Used by:
 * - packages/browser/src/client/runner.ts (runtime APIs)
 *
 * User test code importing '@rstest/core' is not aliased here; the browser
 * build keeps that request external against `globalThis['@rstest/core']`
 * (see `applyWebMockRspackConfig`), mirroring the node build's external.
 */

// Runtime API for creating test runtime in browser
export { createRstestRuntime } from './runtime/api';
export {
  getCurrentTestTimeout,
  registerElementExpect,
} from './runtime/api/expect';
// The Node pool owns the cleanup hooks also exported by runtime/api/public.
export {
  afterAll,
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFailed,
  onTestFinished,
  rs,
  rstest,
  test,
  type Assertion,
  type Mock,
  type Mocked,
  type MockInstance,
} from './runtime/api/public';
export {
  formatTestError,
  formatTestErrors,
  getRealTimers,
  setRealTimers,
} from './runtime/util';
export { createBrowserTaskContext } from './runtime/worker/taskContext.browser';
export { cleanupWorkerFixtures } from './runtime/runner/fixtures';
export { runSetupFiles } from './runtime/runner/setup';
export type { TaskContext } from './runtime/worker/taskContext';
export type { FileCleanupHooks } from './runtime/runner';
// Types for browser runtime
export type {
  BrowserExpectConfig,
  BrowserRuntimeConfig,
  CoverageMapData,
  CurrentTaskInfo,
  RawTestFileResult,
  RawTestInfo,
  RawTestResult,
  RunnerHooks,
  RuntimeConfig,
  SerializedBrowserRuntimeConfig,
  Test,
  TestFileResult,
  TestInfo,
  TestResult,
  WorkerState,
} from './types';
// Constants needed by browser client
export {
  FIXTURE_CLEANUP_TIMEOUT_MS,
  globalApis,
  RSTEST_API_GLOBAL_KEY,
  RSTEST_ENV_SYMBOL_KEY,
  RSTEST_IMPORT_META_GLOBAL_KEY,
} from './utils/constants';
// Node-parity console argument formatting for the browser console relay.
export { formatConsoleArgs } from './runtime/consoleFormat';
// Shared snapshot header so browser-written `.snap` files match node's.
export { SNAPSHOT_HEADER } from './utils/snapshotPath';
// Browser-safe regexp wire-format decoder (mirrors the host-side encoder used
// by `serializableConfig`). Kept here so the client never re-declares it.
export { deserializeRuntimeConfig } from './utils/regexpWireFormat';
export { toError } from './utils/isError';
