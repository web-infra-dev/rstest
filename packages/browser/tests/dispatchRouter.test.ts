import { describe, expect, it, rstest } from '@rstest/core';
import { HostDispatchRouter } from '../src/dispatchRouter';
import {
  SCREENSHOT_MISMATCH_ERROR_NAME,
  type BrowserDispatchRequest,
} from '../src/protocol';
import { ScreenshotMismatchError } from '../src/screenshotSnapshots';

const createRequest = (
  overrides: Partial<BrowserDispatchRequest> = {},
): BrowserDispatchRequest => {
  return {
    requestId: 'req-1',
    namespace: 'runner',
    method: 'file-start',
    ...overrides,
  };
};

describe('host dispatch router', () => {
  it('should dispatch to registered namespace', async () => {
    const router = new HostDispatchRouter();
    const handler = rstest.fn().mockResolvedValue('ok');
    router.register('runner', handler);

    const response = await router.dispatch(createRequest());

    expect(handler).toHaveBeenCalled();
    expect(response.result).toBe('ok');
    expect(response.error).toBeUndefined();
  });

  it('should return error for missing namespace', async () => {
    const router = new HostDispatchRouter();

    const response = await router.dispatch(createRequest());

    expect(response.error).toContain('No dispatch handler registered');
  });

  it('should mark stale requests', async () => {
    const staleSpy = rstest.fn();
    const handler = rstest.fn().mockResolvedValue('ok');
    const router = new HostDispatchRouter({
      isRunTokenStale: () => true,
      onStale: staleSpy,
    });
    router.register('runner', handler);

    const response = await router.dispatch(
      createRequest({
        runToken: 1,
      }),
    );

    expect(response.stale).toBe(true);
    expect(staleSpy).toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('forwards ScreenshotMismatchError name with or without comparison and omits errorName for generic errors', async () => {
    const router = new HostDispatchRouter();
    router.register('browser', async (request) => {
      if (request.method === 'mismatch-headless') {
        throw new ScreenshotMismatchError('pixel mismatch');
      }
      if (request.method === 'mismatch-headed') {
        throw new ScreenshotMismatchError('pixel mismatch', {
          reference: 'ref',
          actual: 'act',
          diff: 'dif',
        });
      }
      if (request.method === 'unstable') {
        throw new Error('Screenshot did not become stable within 150ms.');
      }
      throw new Error(`Unexpected dispatch method: ${request.method}`);
    });

    const headless = await router.dispatch(
      createRequest({ namespace: 'browser', method: 'mismatch-headless' }),
    );
    expect(headless).toEqual({
      requestId: 'req-1',
      runToken: undefined,
      error: 'pixel mismatch',
      errorName: SCREENSHOT_MISMATCH_ERROR_NAME,
    });

    const headed = await router.dispatch(
      createRequest({ namespace: 'browser', method: 'mismatch-headed' }),
    );
    expect(headed).toEqual({
      requestId: 'req-1',
      runToken: undefined,
      error: 'pixel mismatch',
      errorName: SCREENSHOT_MISMATCH_ERROR_NAME,
      screenshotComparison: {
        reference: 'ref',
        actual: 'act',
        diff: 'dif',
      },
    });

    const unstable = await router.dispatch(
      createRequest({ namespace: 'browser', method: 'unstable' }),
    );
    expect(unstable).toEqual({
      requestId: 'req-1',
      runToken: undefined,
      error: 'Screenshot did not become stable within 150ms.',
    });
  });
});
