import { type BirpcOptions, type BirpcReturn, createBirpc } from 'birpc';
import { isRpcEnvelope, wrapRpc } from '../../pool/protocol';
import type { RuntimeRPC, ServerRPC } from '../../types';
import { channel } from './channels';

type WorkerRPC = BirpcReturn<RuntimeRPC, ServerRPC>;

export const waitForPendingRpcWrites = (): Promise<void> =>
  channel.waitForPendingWrites();

type WorkerRpcOptions = Pick<
  BirpcOptions<RuntimeRPC>,
  'on' | 'post' | 'serialize' | 'deserialize' | 'eventNames'
>;

// VM workers wait for runner hooks during teardown. In other pools only
// onTestCaseFailure needs a reply before the runner can continue.
const runnerEvents: (keyof RuntimeRPC)[] = [
  'onTestFileStart',
  'onTestFileReady',
  'onTestSuiteStart',
  'onTestSuiteResult',
  'onTestCaseStart',
  'onTestCaseResult',
];

export function createWorkerRpcOptions({
  isVmPool,
  dispose = [],
}: {
  isVmPool: boolean;
  dispose?: (() => void)[];
}): WorkerRpcOptions {
  return {
    eventNames: isVmPool ? undefined : runnerEvents,
    post(v) {
      channel.send(wrapRpc(v));
    },
    on(fn) {
      const handler = (message: any, ...extras: any) => {
        if (!isRpcEnvelope(message)) {
          return;
        }
        return fn(message.payload, ...extras);
      };
      channel.on(handler);
      dispose.push(() => channel.off(handler));
    },
  };
}

export function createRuntimeRpc(
  options: WorkerRpcOptions,
  createBirpcImpl: typeof createBirpc = createBirpc,
): { rpc: WorkerRPC } {
  const rpc = createBirpcImpl<RuntimeRPC, ServerRPC>(
    {},
    {
      ...options,
      // Disable timeout for worker RPC calls, as some operations may take a long time and we don't want them to fail due to timeout.
      timeout: -1,
    },
  );

  return {
    rpc,
  };
}
