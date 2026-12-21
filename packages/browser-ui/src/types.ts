import type {
  BrowserDispatchRequest,
  BrowserDispatchResponse,
  BrowserHostConfig,
  BrowserProjectWireRow,
  ContainerRpcMethods,
  HostRpcMethods,
  RunnerEnvelope,
  TestFileInfo,
  VersionedTestFileSet,
} from '@rstest/browser/protocol';

import type {
  RawTestInfo,
  RawTestResult,
} from '@rstest/core/internal/browser-runtime';

/**
 * Browser UI types
 *
 * Keep protocol types (locator IR + snapshot/browser RPC) in sync with
 * @rstest/browser by importing from the shared source.
 */

export type ThemeMode = 'dark' | 'light' | 'system';

export type TestSelection = { file: string; caseId?: string };

export type TestErrors = NonNullable<RawTestResult['errors']>;
export type TestLocation = NonNullable<RawTestInfo['location']>;

export type TestFileReadyPayload = {
  testPath: string;
  tests: RawTestInfo[];
};

export type TestCaseStartPayload = Extract<RawTestInfo, { type: 'case' }>;

export type {
  BrowserDispatchRequest,
  BrowserDispatchResponse,
  BrowserHostConfig,
  BrowserProjectWireRow,
  ContainerRpcMethods as ContainerRPC,
  HostRpcMethods as HostRPC,
  RunnerEnvelope,
  TestFileInfo,
  VersionedTestFileSet,
};
