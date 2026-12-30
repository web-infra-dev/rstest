import { createContext, runInContext } from 'node:vm';
import type { Window as HappyDOMWindow } from 'happy-dom';
import type {
  TestEnvironmentContext,
  TestEnvironmentReturn,
} from '../../../types';
import { checkPkgInstalled } from '../../util';
import {
  addDefaultErrorHandler,
  getNodeTimerPrimitives,
  type HappyDOMModule,
  installGlobal,
  installObjectURLTracker,
  installTimerTracking,
} from './utils';

type HappyDOMOptions = ConstructorParameters<typeof HappyDOMWindow>[0];

const loadHappyDOM = async (
  dependency?: HappyDOMModule,
): Promise<HappyDOMModule> => {
  if (!dependency) {
    checkPkgInstalled('happy-dom');
  }
  return dependency ?? import('happy-dom');
};

const createHappyDOMWindow = (
  dependency: HappyDOMModule,
  options: HappyDOMOptions,
  console: Console | undefined,
) => {
  const { Window, GlobalWindow } = dependency;
  // Prefer GlobalWindow so globals such as TextEncoder and Uint8Array are
  // exposed; Window keeps compatibility with older happy-dom releases.
  const WindowClass = GlobalWindow || Window;
  const resolvedOptions = options ?? {};
  const win = new WindowClass({
    ...resolvedOptions,
    url: resolvedOptions.url || 'http://localhost:3000',
    console,
  });
  // Happy DOM 21 made iframe loading opt-in. Enable it when supported to
  // preserve the previous default; older versions already allow iframe loads.
  if ('enableIframePageLoading' in win.happyDOM.settings) {
    const settings = resolvedOptions.settings ?? {};
    win.happyDOM.settings.enableIframePageLoading =
      settings.enableIframePageLoading ?? !settings.disableIframePageLoading;
  }
  return win;
};

/**
 * The global `Headers` stays Node's, but happy-dom reads any `Headers` other
 * than its own as an empty object. Its `Request`, `Response` and `fetch` all
 * build headers through `win.Headers`, so unpack Node's instances there.
 */
const acceptNodeHeaders = (
  win: InstanceType<HappyDOMModule['Window']>,
  NodeHeaders: typeof Headers,
): void => {
  const HappyDOMHeaders = win.Headers;
  Object.assign(win, {
    Headers: class Headers extends HappyDOMHeaders {
      constructor(init?: ConstructorParameters<typeof HappyDOMHeaders>[0]) {
        super(init instanceof NodeHeaders ? [...init] : init);
      }
    },
  });
};

const captureHappyDOMClose = (
  win: InstanceType<HappyDOMModule['Window']>,
): (() => Promise<void>) => {
  // Window.close() only closes popups. The detached window owns a browser
  // page that must be closed to release its frames and document.
  // Capture before installGlobal exposes write-through globals so test
  // mutations to `window.happyDOM` cannot break teardown.
  const { happyDOM } = win;
  return happyDOM.close.bind(happyDOM);
};

export const setupEnvironment = async (
  global: typeof globalThis,
  options: HappyDOMOptions,
  context: TestEnvironmentContext,
  dependency?: HappyDOMModule,
): Promise<TestEnvironmentReturn> => {
  const happyDOM = await loadHappyDOM(dependency);
  const nodeTimers = getNodeTimerPrimitives(global);
  const win = createHappyDOMWindow(
    happyDOM,
    options,
    console && global.console ? global.console : undefined,
  );
  // Under `--no-experimental-fetch` Node has no `Headers`, and happy-dom's own
  // becomes the global.
  if (global.Headers) {
    acceptNodeHeaders(win, global.Headers);
  }
  const cleanupObjectURLs = installObjectURLTracker(
    win.URL as unknown as typeof URL,
    context,
  );

  const closeWindow = captureHappyDOMClose(win);
  const cleanupGlobal = installGlobal(global, win, {
    // jsdom doesn't support Request and Response, but happy-dom does
    additionalKeys: ['Request', 'Response', 'MessagePort', 'fetch', 'URL'],
  });
  const cleanupTimers = installTimerTracking(global, nodeTimers, context);

  const cleanupHandler = addDefaultErrorHandler(global as unknown as Window);

  return {
    async teardown() {
      cleanupHandler();
      cleanupTimers();
      cleanupObjectURLs();
      try {
        await closeWindow();
      } finally {
        cleanupGlobal();
      }
    },
  };
};

export const setupVM = async (
  options: HappyDOMOptions,
  context: TestEnvironmentContext,
  dependency?: HappyDOMModule,
): Promise<{
  context: ReturnType<typeof createContext>;
  teardown: () => Promise<void>;
}> => {
  const happyDOM = await loadHappyDOM(dependency);
  const win = createHappyDOMWindow(happyDOM, options, undefined);
  const nodeTimers = getNodeTimerPrimitives();
  // Native modules can retain VM callbacks after the DOM is disposed (for
  // example graceful-fs patches fs.close). Keep their Node timer primitives
  // outside the DOM globals that cleanupGlobal removes.
  const vmContext = createContext({ ...nodeTimers });
  const vmGlobal = runInContext('globalThis', vmContext) as typeof globalThis;
  const cleanupObjectURLs = installObjectURLTracker(
    win.URL as unknown as typeof URL,
    context,
  );
  const closeWindow = captureHappyDOMClose(win);
  const cleanupGlobal = installGlobal(vmGlobal, win, {
    additionalKeys: ['Request', 'Response', 'MessagePort', 'fetch', 'URL'],
    preserveExistingKeys: true,
  });
  const cleanupTimers = installTimerTracking(vmGlobal, nodeTimers, context);
  const cleanupHandler = addDefaultErrorHandler(vmGlobal as unknown as Window);

  return {
    context: vmContext,
    async teardown() {
      cleanupHandler();
      cleanupTimers();
      cleanupObjectURLs();
      cleanupGlobal();
      await closeWindow();
    },
  };
};
