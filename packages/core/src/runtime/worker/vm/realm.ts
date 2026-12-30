import { types } from 'node:util';
import { createContext, runInContext, Script, type Context } from 'node:vm';
import type { MaybePromise, RunWorkerOptions } from '../../../types';
import type { TestEnvironmentModuleFallback } from '../../../pool/protocol';
import { vmMockFactories, type RealmMockFactory } from '../../api/mockRegistry';
import { environmentLoaders } from '../env/registry';
import { loadTestEnvironmentModule } from '../env/testEnvironmentModule';
import {
  installObjectURLTracker,
  installTimerTracking,
  type NodeTimerPrimitives,
} from '../env/utils';
import { captureVmContextKeys } from './context';
import {
  installVmNodeGlobals,
  installWorkerHTMLElement,
  type VmRuntimeGlobal,
} from './nodeGlobals';

// The VM wrapper must forward the original receiver to the worker recorder.
// Sloppy mode would substitute the global object or box primitives.
const mockCallableScript = new Script(`
  "use strict";
  (apply, construct) => implementation => function spy(...args) {
    return new.target
      ? construct(implementation, args, new.target)
      : apply(implementation, this, args);
  }
`);

const { getOwnPropertyDescriptor, getPrototypeOf, hasOwn } = Object;
const { isProxy } = types;
const { ownKeys } = Reflect;
const hostFunctionPrototype = Function.prototype;

function hasOnlyHostProperties(prototype: object): boolean {
  const keys = ownKeys(prototype);
  for (let i = 0; i < keys.length; i++) {
    if (!(keys[i]! in hostFunctionPrototype)) return false;
  }
  return true;
}

export const prepareVmRuntimeRealm = async (
  context: RunWorkerOptions['options']['context'],
  cleanupFns: (() => MaybePromise<void>)[],
  onTestEnvironmentFallback?: (fallback: TestEnvironmentModuleFallback) => void,
): Promise<{
  initialKeys: Set<string | symbol>;
  runtimeError: typeof Error;
  runtimeGlobal: VmRuntimeGlobal;
  vmContext: Context;
  setVirtualConsoleTarget?: (target: Console) => void;
}> => {
  const { testEnvironment } = context.runtimeConfig;
  let vmContext: Context;
  let setVirtualConsoleTarget: ((target: Console) => void) | undefined;
  if (testEnvironment.name === 'node') {
    vmContext = createContext({});
  } else {
    const loadEnvironment = environmentLoaders[testEnvironment.name];
    if (!loadEnvironment) {
      throw new Error(`Unknown test environment: ${testEnvironment.name}`);
    }
    const [{ setupVM }, environmentModule] = await Promise.all([
      loadEnvironment(),
      loadTestEnvironmentModule(
        context.testEnvironmentModule,
        onTestEnvironmentFallback,
      ),
    ]);
    const vmEnvironment = await setupVM(
      testEnvironment.options || {},
      { scope: 'file' },
      environmentModule,
    );
    vmContext = vmEnvironment.context;
    cleanupFns.push(vmEnvironment.teardown);
    setVirtualConsoleTarget = vmEnvironment.setVirtualConsoleTarget;
  }

  const { runtimeGlobal, callable, plainObject } = runInContext(
    '({ runtimeGlobal: globalThis, callable: () => {}, plainObject: {} })',
    vmContext,
  ) as {
    runtimeGlobal: VmRuntimeGlobal;
    callable: (...args: never[]) => unknown;
    plainObject: object;
  };
  const functionPrototype = getPrototypeOf(callable);
  const objectPrototype = getPrototypeOf(plainObject);
  const functionConstructor = getOwnPropertyDescriptor(
    functionPrototype,
    'constructor',
  )?.value;
  // A custom environment can replace both globalThis.Function and the
  // prototype's constructor before the worker attaches to its VM.
  const nativeConstructor =
    typeof functionConstructor === 'function' &&
    Function.prototype.toString.call(functionConstructor) ===
      Function.prototype.toString.call(Function);
  let makeCallable: RealmMockFactory | undefined;
  vmMockFactories.set(runtimeGlobal, {
    hasPlainMetadata(implementation) {
      // tinyspy also inspects the VM's intrinsic prototypes when called from
      // the worker. Unusual shapes retain its full descriptor/constructor path.
      if (
        isProxy(implementation) ||
        getPrototypeOf(implementation) !== functionPrototype
      )
        return false;
      const keys = ownKeys(implementation);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key !== 'length' && key !== 'name' && key !== 'prototype')
          return false;
      }
      if (
        !nativeConstructor ||
        functionConstructor === Function ||
        getOwnPropertyDescriptor(runtimeGlobal, 'Function')?.value !==
          functionConstructor ||
        getPrototypeOf(hostFunctionPrototype) !== Object.prototype ||
        getPrototypeOf(functionPrototype) !== objectPrototype ||
        getPrototypeOf(objectPrototype) !== null ||
        '_isMockFunction' in implementation
      )
        return false;
      if (
        typeof getOwnPropertyDescriptor(implementation, 'name')?.value !==
          'string' ||
        typeof getOwnPropertyDescriptor(implementation, 'length')?.value !==
          'number'
      )
        return false;
      if ('prototype' in implementation) {
        const prototype = getOwnPropertyDescriptor(implementation, 'prototype');
        if (!prototype || !hasOwn(prototype, 'value')) return false;
      }
      return (
        hasOnlyHostProperties(functionPrototype) &&
        hasOnlyHostProperties(objectPrototype)
      );
    },
    makeCallable(implementation) {
      makeCallable ??= mockCallableScript.runInContext(vmContext)(
        Reflect.apply,
        Reflect.construct,
      ) as RealmMockFactory;
      return makeCallable(implementation);
    },
  });
  const runtimeError = runInContext('Error', vmContext) as typeof Error;
  if (testEnvironment.name !== 'node') {
    cleanupFns.push(installWorkerHTMLElement(runtimeGlobal));
  }
  installVmNodeGlobals(runtimeGlobal, vmContext);
  if (testEnvironment.name === 'node') {
    const nodeTimers: NodeTimerPrimitives = {
      clearImmediate: globalThis.clearImmediate,
      clearInterval: globalThis.clearInterval,
      clearTimeout: globalThis.clearTimeout,
      setImmediate: globalThis.setImmediate,
      setInterval: globalThis.setInterval,
      setTimeout: globalThis.setTimeout,
    };
    cleanupFns.push(
      installTimerTracking(runtimeGlobal, nodeTimers, { scope: 'file' }),
      installObjectURLTracker(runtimeGlobal.URL, { scope: 'file' }),
    );
  }
  return {
    initialKeys: captureVmContextKeys(vmContext),
    runtimeError,
    runtimeGlobal,
    setVirtualConsoleTarget,
    vmContext,
  };
};
