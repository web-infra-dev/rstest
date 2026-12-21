import { DISPATCH_MESSAGE_TYPE, DISPATCH_RPC_BRIDGE_NAME } from './protocol';
import type {
  BrowserDispatchRequest,
  BrowserHostConfig,
  RunnerEnvelope,
} from './protocol';

declare global {
  // eslint-disable-next-line no-var
  var __coverage__: Record<string, unknown> | undefined;

  interface Window {
    __RSTEST_BROWSER_OPTIONS__?: BrowserHostConfig;
    // Keyed by the sentinel constants so the declared global name and the
    // constant are the same source — renaming a constant moves this key with it,
    // and every `window[CONST]` access site stays in lockstep automatically.
    [DISPATCH_MESSAGE_TYPE]?: (
      envelope: RunnerEnvelope,
    ) => Promise<void> | void;
    [DISPATCH_RPC_BRIDGE_NAME]?: (
      request: BrowserDispatchRequest,
    ) => Promise<unknown>;
  }
}
