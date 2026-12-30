import { Blob as NodeBlob } from 'node:buffer';
import { createRequire } from 'node:module';
import { URL as NodeURL } from 'node:url';
import { runInContext } from 'node:vm';
import type vm from 'node:vm';
import type { ConstructorOptions, DOMWindow } from 'jsdom';
import type {
  TestEnvironmentContext,
  TestEnvironmentReturn,
} from '../../../types';
import { checkPkgInstalled } from '../../util';
import {
  addDefaultErrorHandler,
  getNodeTimerPrimitives,
  installGlobal,
  installObjectURLTracker,
  installTimerTracking,
  type JSDOMModule,
} from './utils';

type JSDOMOptions = ConstructorOptions & {
  html?: string | ArrayBufferLike;
  console?: boolean;
};

type JSDOMBlobImpl = {
  _buffer?: Uint8Array;
  _bytes?: Uint8Array;
};

export type JSDOMDependency = {
  retryWithNative?: <T>(
    error: unknown,
    construct: (native: JSDOMDependency) => T,
  ) => Promise<T>;
  module: JSDOMModule;
  resolvedPath: string;
  blobConvert?: (globalObject: unknown, wrapper: unknown) => unknown;
};

type JSDOMBlobModule = {
  is: (value: unknown) => boolean;
  convert: (globalObject: unknown, wrapper: unknown) => JSDOMBlobImpl;
};

type VirtualConsoleForwarder =
  | {
      forwardTo(console: Console): unknown;
    }
  | {
      sendTo(console: Console): unknown;
    };

export const forwardVirtualConsole = (
  virtualConsole: VirtualConsoleForwarder,
  console: Console,
): void => {
  if ('forwardTo' in virtualConsole) {
    virtualConsole.forwardTo(console);
  } else {
    virtualConsole.sendTo(console);
  }
};

const createDeferredConsole = (): {
  console: Console;
  setTarget: (target: Console) => void;
} => {
  let target: Console | undefined;
  const pending: { method: PropertyKey; args: unknown[] }[] = [];
  const methods = Object.fromEntries(
    Object.keys(globalThis.console).map((method) => [method, undefined]),
  );
  const deferred = new Proxy(methods, {
    get:
      (_target, method: PropertyKey) =>
      (...args: unknown[]) => {
        if (target) {
          const fn = Reflect.get(target, method);
          if (typeof fn === 'function') {
            Reflect.apply(fn, target, args);
          }
          return;
        }
        pending.push({ method, args });
      },
  }) as unknown as Console;

  return {
    console: deferred,
    setTarget(nextTarget) {
      target = nextTarget;
      for (const { args, method } of pending.splice(0)) {
        const fn = Reflect.get(target, method);
        if (typeof fn === 'function') {
          Reflect.apply(fn, target, args);
        }
      }
    },
  };
};

function patchAddEventListener(
  window: DOMWindow,
  NodeAbortSignal: typeof AbortSignal,
): () => void {
  const abortBridges = new WeakMap<
    AbortSignal,
    { controller: AbortController; forwardingSignal: AbortSignal }
  >();
  const JSDOMAbortController = window.AbortController;
  const eventTargetPrototype = window.EventTarget.prototype;
  const originalAddEventListener = eventTargetPrototype.addEventListener;

  const getCompatibleSignal = (signal: unknown): unknown => {
    if (
      typeof signal !== 'object' ||
      signal === null ||
      !Object.prototype.isPrototypeOf.call(NodeAbortSignal.prototype, signal)
    ) {
      return signal;
    }

    const nodeSignal = signal as AbortSignal;
    let bridge = abortBridges.get(nodeSignal);
    if (!bridge) {
      const controller = new JSDOMAbortController();
      const forwardingSignal = NodeAbortSignal.any([nodeSignal]);
      if (forwardingSignal.aborted) {
        controller.abort(forwardingSignal.reason);
      } else {
        forwardingSignal.addEventListener(
          'abort',
          () => controller.abort(forwardingSignal.reason),
          { once: true },
        );
      }
      bridge = { controller, forwardingSignal };
      abortBridges.set(nodeSignal, bridge);
    }
    return bridge.controller.signal;
  };

  eventTargetPrototype.addEventListener = function addEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void {
    const optionsValue = options as unknown;
    if (
      optionsValue !== null &&
      (typeof optionsValue === 'object' || typeof optionsValue === 'function')
    ) {
      const listenerOptions = optionsValue as object;
      const read = (key: keyof AddEventListenerOptions) =>
        Reflect.get(listenerOptions, key, listenerOptions);

      return originalAddEventListener.call(this, type, callback, {
        get capture() {
          return read('capture');
        },
        get once() {
          return read('once');
        },
        get passive() {
          return read('passive');
        },
        get signal() {
          return getCompatibleSignal(read('signal')) as AbortSignal | undefined;
        },
      });
    }

    return originalAddEventListener.call(this, type, callback, options);
  };

  return () => {
    eventTargetPrototype.addEventListener = originalAddEventListener;
  };
}

const loadJSDOM = async (
  dependency?: JSDOMDependency,
): Promise<JSDOMDependency> => {
  if (dependency) {
    return dependency;
  }

  checkPkgInstalled('jsdom');
  const require = createRequire(import.meta.url);
  return {
    module: await import('jsdom'),
    resolvedPath: require.resolve('jsdom'),
  };
};

const createJSDOM = async (
  dependency: JSDOMDependency | undefined,
  options: Record<string, any>,
  context: TestEnvironmentContext,
  enableVirtualConsole: boolean,
  virtualConsoleTarget?: Console,
) => {
  const {
    html = '<!DOCTYPE html>',
    userAgent,
    url = 'http://localhost:3000',
    contentType = 'text/html',
    pretendToBeVisual = true,
    includeNodeLocations = false,
    runScripts = 'dangerously',
    resources,
    console = false,
    cookieJar = false,
    beforeParse,
    ...restOptions
  } = options as JSDOMOptions;
  let parsingStarted = false;
  const construct = (jsdom: JSDOMDependency) => {
    const { CookieJar, JSDOM, ResourceLoader, VirtualConsole } = jsdom.module;
    let cleanupObjectURLs = () => {};
    const virtualConsole =
      console && enableVirtualConsole ? new VirtualConsole() : undefined;
    const deferredConsole =
      virtualConsole && !virtualConsoleTarget
        ? createDeferredConsole()
        : undefined;
    if (virtualConsole) {
      forwardVirtualConsole(
        virtualConsole,
        virtualConsoleTarget ?? deferredConsole!.console,
      );
    }
    const dom = new JSDOM(html, {
      pretendToBeVisual,
      resources:
        resources ??
        (userAgent ? new ResourceLoader({ userAgent }) : undefined),
      runScripts,
      url,
      virtualConsole,
      cookieJar: cookieJar ? new CookieJar() : undefined,
      includeNodeLocations,
      contentType,
      userAgent,
      ...restOptions,
      beforeParse(window) {
        // From here on, retrying can replay user hooks or scripts in the HTML.
        parsingStarted = true;
        beforeParse?.(window);
        cleanupObjectURLs = installJSDOMObjectURL(
          window,
          context,
          jsdom.resolvedPath,
          jsdom.blobConvert,
        );
      },
    });

    return {
      cleanupObjectURLs: () => cleanupObjectURLs(),
      dom,
      setVirtualConsoleTarget: (target: Console) =>
        deferredConsole?.setTarget(target),
      virtualConsole,
    };
  };

  const jsdom = await loadJSDOM(dependency);
  try {
    return construct(jsdom);
  } catch (error) {
    if (parsingStarted || !jsdom.retryWithNative) {
      throw error;
    }
    return jsdom.retryWithNative(error, construct);
  }
};

function installJSDOMObjectURL(
  window: DOMWindow,
  context: TestEnvironmentContext,
  resolvedPath: string,
  bundledBlobConvert?: (globalObject: unknown, wrapper: unknown) => unknown,
): () => void {
  const implSymbol = Object.getOwnPropertySymbols(new window.Blob())[0];
  const getImpl = implSymbol
    ? (blob: NodeBlob | Blob | MediaSource) =>
        (blob as unknown as Record<symbol, JSDOMBlobImpl>)[implSymbol]
    : (blob: NodeBlob | Blob | MediaSource) => {
        if (bundledBlobConvert) {
          try {
            return bundledBlobConvert(window, blob) as JSDOMBlobImpl;
          } catch {
            // Node Blob values belong to a different implementation.
          }
        }
        // jsdom 31.3 removed idl/utils.js. The Blob interface works across
        // both layouts and can also unwrap a separately imported native Blob.
        const nativeBlob: JSDOMBlobModule = createRequire(resolvedPath)(
          'jsdom/lib/generated/idl/Blob.js',
        );
        return nativeBlob.is(blob)
          ? nativeBlob.convert(window, blob)
          : undefined;
      };
  const URLConstructor = window.URL as typeof URL;
  const createDescriptor = Object.getOwnPropertyDescriptor(
    URLConstructor,
    'createObjectURL',
  );
  const revokeDescriptor = Object.getOwnPropertyDescriptor(
    URLConstructor,
    'revokeObjectURL',
  );

  if (typeof URLConstructor.createObjectURL !== 'function') {
    Object.defineProperty(URLConstructor, 'createObjectURL', {
      value(blob: NodeBlob | Blob | MediaSource): string {
        // The private Symbol(impl) is shared by Blob wrappers from other jsdom
        // realms, unlike their constructors.
        const impl = getImpl(blob);
        const bytes = impl?._buffer ?? impl?._bytes;
        if (bytes) {
          return NodeURL.createObjectURL(
            new NodeBlob([bytes], { type: (blob as Blob).type }),
          );
        }
        return NodeURL.createObjectURL(blob as NodeBlob);
      },
      configurable: true,
      writable: true,
    });
  }
  if (typeof URLConstructor.revokeObjectURL !== 'function') {
    Object.defineProperty(URLConstructor, 'revokeObjectURL', {
      value(url: string): void {
        NodeURL.revokeObjectURL(url);
      },
      configurable: true,
      writable: true,
    });
  }

  // The polyfill above is behavior and always installs, unlike the tracker
  // below, which only feeds environment teardown.
  const cleanupObjectURLs = installObjectURLTracker(URLConstructor, context);
  return () => {
    cleanupObjectURLs();
    if (createDescriptor) {
      Object.defineProperty(
        URLConstructor,
        'createObjectURL',
        createDescriptor,
      );
    } else {
      Reflect.deleteProperty(URLConstructor, 'createObjectURL');
    }
    if (revokeDescriptor) {
      Object.defineProperty(
        URLConstructor,
        'revokeObjectURL',
        revokeDescriptor,
      );
    } else {
      Reflect.deleteProperty(URLConstructor, 'revokeObjectURL');
    }
  };
}

export const setupEnvironment = async (
  global: typeof globalThis,
  options: Record<string, any>,
  context: TestEnvironmentContext,
  dependency?: JSDOMDependency,
): Promise<TestEnvironmentReturn> => {
  const nodeTimers = getNodeTimerPrimitives(global);

  const { cleanupObjectURLs, dom } = await createJSDOM(
    dependency,
    options,
    context,
    global.console !== undefined,
    global.console,
  );
  const cleanupAddEventListener = patchAddEventListener(
    dom.window,
    global.AbortSignal,
  );

  // Capture the real close method before installGlobal forwards test writes
  // (e.g. `window.close = rstest.fn()`) back onto `dom.window`.
  const closeWindow = dom.window.close.bind(dom.window);
  const cleanupGlobal = installGlobal(global, dom.window, {
    additionalKeys: ['URL', 'URLSearchParams'],
  });
  const cleanupTimers = installTimerTracking(global, nodeTimers, context);

  const cleanupHandler = addDefaultErrorHandler(global as unknown as Window);

  return {
    teardown() {
      cleanupHandler();
      cleanupAddEventListener();
      cleanupObjectURLs();
      cleanupTimers();
      try {
        closeWindow();
      } finally {
        cleanupGlobal();
      }
    },
  };
};

export const setupVM = async (
  options: Record<string, any>,
  context: TestEnvironmentContext,
  dependency?: JSDOMDependency,
): Promise<{
  context: vm.Context;
  setVirtualConsoleTarget: (target: Console) => void;
  teardown: () => void;
}> => {
  const { cleanupObjectURLs, dom, setVirtualConsoleTarget, virtualConsole } =
    await createJSDOM(dependency, options, context, true);
  const vmContext = dom.getInternalVMContext();
  const nodeTimers = getNodeTimerPrimitives();
  const vmGlobal = runInContext('globalThis', vmContext) as typeof globalThis;
  // After tracking stops, retained native-module callbacks still need Node
  // timers: jsdom's timers stop scheduling once its window has been closed.
  Object.assign(vmGlobal, nodeTimers);
  // The bridge must capture jsdom's controller before Node's globals replace it.
  const cleanupAddEventListener = patchAddEventListener(
    dom.window,
    globalThis.AbortSignal,
  );
  Object.assign(vmGlobal, {
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
  });
  // Capture the real close method before returning the VM context so test
  // writes (e.g. `window.close = rstest.fn()`) cannot hijack teardown.
  const closeWindow = dom.window.close.bind(dom.window);
  const cleanupTimers = installTimerTracking(vmGlobal, nodeTimers, context);
  const cleanupHandler = addDefaultErrorHandler(vmGlobal as unknown as Window);

  return {
    context: vmContext,
    setVirtualConsoleTarget: (target) => {
      if (virtualConsole) {
        setVirtualConsoleTarget(target);
      }
    },
    teardown() {
      cleanupHandler();
      cleanupAddEventListener();
      cleanupObjectURLs();
      cleanupTimers();
      closeWindow();
    },
  };
};
