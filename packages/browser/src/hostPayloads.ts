import type {
  RawTestCaseInfo,
  RawTestFileInfo,
  RawTestResult,
  RawTestSuiteInfo,
} from '@rstest/core/internal/browser';
import type { BrowserClientMessage, BrowserLogPayload } from './protocol';

/** Payload for test file start event — single-sourced from the wire protocol. */
export type TestFileStartPayload = Extract<
  BrowserClientMessage,
  { type: 'file-start' }
>['payload'];

/** Payload for log event — single-sourced from the wire protocol. */
export type LogPayload = BrowserLogPayload;

/** Payload for fatal error event — single-sourced from the wire protocol. */
export type FatalPayload = Extract<
  BrowserClientMessage,
  { type: 'fatal' }
>['payload'];

export type TestFileReadyPayload = RawTestFileInfo;
export type TestSuiteStartPayload = RawTestSuiteInfo;
export type TestSuiteResultPayload = RawTestResult;
export type TestCaseStartPayload = RawTestCaseInfo;

export const toFatalError = (payload: FatalPayload | undefined): Error => {
  const error = new Error(
    payload?.message ?? 'Fatal browser error',
    payload?.cause !== undefined ? { cause: payload.cause } : undefined,
  );
  // Clear the host-side stack when the browser payload carries no stack so
  // reporters never print an internal `@rstest/browser` frame as user code.
  error.stack = payload?.stack || undefined;
  return error;
};
