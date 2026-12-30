import { GLOBAL_EXPECT } from '@vitest/expect';
import { config as chaiConfig, use, util } from 'chai';
import vm from 'node:vm';
import {
  createExpect,
  createFileExpect,
  isolateExpectExtensions,
  getCurrentTestTimeout,
  setupChaiConfig,
  registerElementExpect,
} from '../../../src/runtime/api/expect';
import {
  type FileContext,
  setFileContext,
} from '../../../src/runtime/fileContext';
import { setupVM } from '../../../src/runtime/worker/env/jsdom';
import { setRealTimers } from '../../../src/runtime/util';
import type { TestCase, WorkerState } from '../../../src/types';
import { toNativePath } from '../../../src/utils/helper';

const fakeTest = (name: string, concurrent = false) =>
  ({ name, concurrent }) as unknown as TestCase;
type ElementExpect = {
  element: (locator: unknown) => unknown;
};

// Publish a fake running file: the singleton resolves the current test and
// worker state through this context at call time, as production does.
const publishFile = (
  testPath: string,
  currentTestName: string,
  concurrent = false,
  runtimeGlobal?: Record<string, unknown>,
) => {
  setFileContext({
    workerState: { testPath, runtimeConfig: {} } as WorkerState,
    runtimeGlobal,
    testRunner: {
      getCurrentTest: () => fakeTest(currentTestName, concurrent),
      getCurrentTimeoutContext: () => undefined,
    },
  } as FileContext);
};

// `createFileExpect` assigns `globalThis[GLOBAL_EXPECT]` — the slot the OUTER
// rstest runtime (running this test file) also owns. Restore it after each
// test so the framework's own per-test expect state handling keeps working.
// @ts-expect-error symbol index
const frameworkExpect = globalThis[GLOBAL_EXPECT];
afterEach(() => {
  // @ts-expect-error symbol index
  globalThis[GLOBAL_EXPECT] = frameworkExpect;
  registerElementExpect(() => undefined);
});

it.each([
  ['({ value: 1 })', '{ value: 1 }'],
  ['({ nested: { value: 1 } })', '{ nested: { value: 1 } }'],
  ['Object.assign(Object.create(null), { value: 1 })', '{ value: 1 }'],
  [
    "({ constructor: 'custom', value: 1 })",
    "{ constructor: 'custom', value: 1 }",
  ],
  ['new (class Item { value = 1 })()', 'Item{ value: 1 }'],
  ['new (class Object { value = 1 })()', 'Object{ value: 1 }'],
  [
    'Object.assign(Object.create({ inherited: true }), { value: 1 })',
    'Object{ value: 1 }',
  ],
  [
    "({ [Symbol.for('chai/inspect')]() { return 'custom value' } })",
    'custom value',
  ],
  [
    "({ [Symbol.for('nodejs.util.inspect.custom')]() { return 'custom value' } })",
    'custom value',
  ],
])('formats cross-realm values: %s', (source, expected) => {
  const value: unknown = vm.runInNewContext(source);
  expect(util.inspect(value)).toBe(expected);
});

it('resets omitted Chai options before applying the next project config', () => {
  setupChaiConfig({ showDiff: false, truncateThreshold: 0 });
  setupChaiConfig({ showDiff: true });

  expect(chaiConfig.showDiff).toBe(true);
  expect(chaiConfig.truncateThreshold).toBe(40);
});

it('deduplicates Chai plugins only after successful registration', () => {
  const plugin = rs.fn().mockImplementationOnce(() => {
    throw new Error('failed to install');
  });

  expect(() => use(plugin)).toThrow('failed to install');
  use(plugin);
  use(plugin);
  expect(plugin).toHaveBeenCalledTimes(2);
});

it('restores pre-existing equality testers and overridden matchers', () => {
  publishFile('/expect', 'extension isolation');
  const fileExpect = createFileExpect(() => {});
  Reflect.set(globalThis, GLOBAL_EXPECT, fileExpect);
  const restoreInitial = isolateExpectExtensions();
  try {
    fileExpect.addEqualityTesters([
      (a, b) =>
        a === 'baseline:left' && b === 'baseline:right' ? true : undefined,
    ]);
    fileExpect.extend({
      toBe: (value) => ({
        pass: value === 'baseline',
        message: () => 'baseline matcher',
      }),
    });
    const restoreFile = isolateExpectExtensions();
    fileExpect.addEqualityTesters([
      (a, b) => (a === 'file:left' && b === 'file:right' ? true : undefined),
    ]);
    fileExpect.extend({
      toBe: (value) => ({
        pass: value === 'file',
        message: () => 'file matcher',
      }),
    });
    fileExpect('file').toBe('different');
    fileExpect('file:left').toEqual('file:right');

    restoreFile();
    fileExpect('baseline').toBe('different');
    fileExpect('baseline:left').toEqual('baseline:right');
    expect(() => fileExpect('file').toBe('different')).toThrow(
      'baseline matcher',
    );
    expect(() => fileExpect('file:left').toEqual('file:right')).toThrow();
  } finally {
    restoreInitial();
  }
  fileExpect(1).toBe(1);
  expect(() => fileExpect(1).toBe(2)).toThrow();
});

it('keeps toThrow promise-aware for regular and cross-realm regexps', async () => {
  const vmContext = vm.createContext({});
  const crossRealmRegExp = vm.runInContext('/expected/', vmContext) as RegExp;

  await expect(Promise.reject(new Error('expected'))).rejects.toThrow(
    /expected/,
  );
  await expect(Promise.reject(new Error('expected'))).rejects.toThrow(
    crossRealmRegExp,
  );
});

it('does not inspect passing toHaveBeenCalledWith arguments', () => {
  publishFile('/expect', 'toHaveBeenCalledWith');
  const fileExpect = createFileExpect(() => {});
  const value = {
    get secret() {
      throw new Error('A passing assertion read this getter');
    },
  };
  const mock = rs.fn();
  mock(value);

  fileExpect(mock).toHaveBeenCalledWith(value);
  fileExpect(mock).toHaveBeenLastCalledWith(value);
  fileExpect(mock).toHaveBeenNthCalledWith(1, value);
  fileExpect(mock).toHaveBeenCalledExactlyOnceWith(value);
});

it('does not compare arguments when exactly-once call count already decides a negated assertion', () => {
  publishFile('/expect', 'toHaveBeenCalledExactlyOnceWith');
  const fileExpect = createFileExpect(() => {});
  const value = {
    get secret() {
      throw new Error('A passing assertion read this getter');
    },
  };
  const mock = rs.fn();

  fileExpect(mock).not.toHaveBeenCalledExactlyOnceWith(value);
  mock();
  mock();
  fileExpect(mock).not.toHaveBeenCalledExactlyOnceWith(value);
});

it('does not compare failed spy arguments a second time', () => {
  publishFile('/expect', 'toHaveBeenCalledWith');
  const fileExpect = createFileExpect(() => {});
  const mock = rs.fn();
  const actual = (function* () {
    yield 'actual';
  })();
  const expected = (function* () {
    yield 'expected';
  })();
  mock(actual);

  expect(() => fileExpect(mock).toHaveBeenCalledWith(expected)).toThrow();
});

it('applies custom equality testers to complete spy call arguments', () => {
  publishFile('/expect', 'toHaveBeenCalledWith');
  const fileExpect = createFileExpect(() => {});
  const acceptedArguments = {};
  const rejectedArguments = {};
  fileExpect.addEqualityTesters([
    (actual, expected) => {
      if (!Array.isArray(actual) || !Array.isArray(expected)) {
        return undefined;
      }
      if (
        actual[0] === acceptedArguments &&
        expected[0] === acceptedArguments
      ) {
        return true;
      }
      if (
        actual[0] === rejectedArguments &&
        expected[0] === rejectedArguments
      ) {
        return false;
      }
      return undefined;
    },
  ]);

  const acceptedMock = rs.fn();
  acceptedMock(acceptedArguments, 'actual');
  fileExpect(acceptedMock).toHaveBeenCalledWith(
    acceptedArguments,
    'different expected argument',
  );

  const rejectedMock = rs.fn();
  rejectedMock(rejectedArguments, 'same argument');
  expect(() =>
    fileExpect(rejectedMock).toHaveBeenCalledWith(
      rejectedArguments,
      'same argument',
    ),
  ).toThrow();
});

it('rejects invalid toHaveBeenNthCalledWith indices even when negated', () => {
  publishFile('/expect', 'toHaveBeenNthCalledWith');
  const fileExpect = createFileExpect(() => {});
  const mock = rs.fn();

  for (const times of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() =>
      fileExpect(mock).not.toHaveBeenNthCalledWith(times, 'argument'),
    ).toThrow('n must be a positive integer');
  }
});

it('does not inspect passing toContain arguments', () => {
  publishFile('/expect', 'toContain');
  const fileExpect = createFileExpect(() => {});
  const value = {
    get secret() {
      throw new Error('A passing assertion read this getter');
    },
  };

  fileExpect([value]).toContain(value);
});

it('matches DOM nodes and token lists from another realm in toContain', async () => {
  const environment = await setupVM({}, { scope: 'file' });
  const runtimeGlobal = vm.runInContext(
    'globalThis',
    environment.context,
  ) as Record<string, unknown>;
  publishFile('/expect', 'toContain', false, runtimeGlobal);
  const fileExpect = createFileExpect(() => {});
  try {
    const parent = vm.runInContext(
      'document.createElement("div")',
      environment.context,
    ) as HTMLElement;
    const child = vm.runInContext(
      'document.createElement("span")',
      environment.context,
    ) as HTMLElement;
    const classList = parent.classList;
    parent.append(child);
    classList.add('active', 'selected');

    fileExpect(parent).toContain(child);
    fileExpect(classList).toContain('selected');
  } finally {
    await environment.teardown();
  }
});

it('uses the current global Node when runtimeGlobal is not provided', () => {
  publishFile('/expect', 'toContain');
  const fileExpect = createFileExpect(() => {});
  const previousNode = Object.getOwnPropertyDescriptor(globalThis, 'Node');
  class TestNode {
    contains(node: TestNode) {
      return node === child;
    }
  }
  const parent = new TestNode();
  const child = new TestNode();

  Object.defineProperty(globalThis, 'Node', {
    configurable: true,
    value: TestNode,
  });
  try {
    fileExpect(parent).toContain(child);
  } finally {
    if (previousNode) {
      Object.defineProperty(globalThis, 'Node', previousNode);
    } else {
      Reflect.deleteProperty(globalThis, 'Node');
    }
  }
});

it('preserves iterable toContain behavior for DOMTokenList lookalikes', () => {
  publishFile('/expect', 'toContain');
  const fileExpect = createFileExpect(() => {});
  const collection = {
    value: 'label',
    contains: () => false,
    *[Symbol.iterator]() {
      yield 'needle';
    },
  };

  fileExpect(collection).toContain('needle');
});

it('preserves iterable toContain behavior for node-shaped values', () => {
  publishFile('/expect', 'toContain');
  const fileExpect = createFileExpect(() => {});
  const item = {
    nodeType: 1,
    contains: () => false,
  };
  const collection = {
    nodeType: 1,
    contains: () => false,
    *[Symbol.iterator]() {
      yield item;
    },
  };

  fileExpect(collection).toContain(item);
});

it('preserves iterable toContain behavior for proxies and classes with DOM-like names', async () => {
  const environment = await setupVM({}, { scope: 'file' });
  const runtimeGlobal = vm.runInContext(
    'globalThis',
    environment.context,
  ) as Record<string, unknown>;
  publishFile('/expect', 'toContain', false, runtimeGlobal);
  const fileExpect = createFileExpect(() => {});
  try {
    const iterable = {
      *[Symbol.iterator]() {
        yield 'needle';
      },
    };
    let proxy: typeof iterable;
    proxy = new Proxy(iterable, {
      getPrototypeOf: () => proxy,
    });
    class Node extends Set<number> {
      get nodeType() {
        return 1;
      }
    }
    class DOMTokenList extends Set<string> {
      get value() {
        return 'active';
      }
    }

    fileExpect(proxy).toContain('needle');
    fileExpect(new Node([1])).toContain(1);
    fileExpect(new DOMTokenList(['active'])).toContain('active');
  } finally {
    await environment.teardown();
  }
});

it('rejects non-iterable toContain receivers, including negated assertions', () => {
  publishFile('/expect', 'toContain');
  const fileExpect = createFileExpect(() => {});

  expect(() => fileExpect(42).not.toContain(1)).toThrow(
    'toContain() expects an array, string, or iterable',
  );
  expect(() => fileExpect({ 0: 1, length: 1 }).not.toContain(1)).toThrow(
    'toContain() expects an array, string, or iterable',
  );
});

it('reads a stateful Symbol.iterator getter only once in toContain', () => {
  publishFile('/expect', 'toContain');
  const fileExpect = createFileExpect(() => {});
  let iteratorLookups = 0;
  const values = {
    get [Symbol.iterator]() {
      iteratorLookups += 1;
      if (iteratorLookups > 1) {
        throw new Error('Symbol.iterator was read more than once');
      }
      return function* () {
        yield 1;
      };
    },
  };

  fileExpect(values).toContain(1);
  expect(iteratorLookups).toBe(1);
});

it('preserves the toContain assertion target for chained matchers', () => {
  publishFile('/expect', 'toContain');
  const fileExpect = createFileExpect(() => {});
  const values = new Set([1]);
  const assertion = fileExpect(values);

  assertion.toContain(1);
  assertion.and.toBe(values);
});

it('treats cross-realm built-ins as the same type in toStrictEqual', () => {
  publishFile('/f1', 't1');
  const fileExpect = createFileExpect(() => {});
  class Point {
    x = 1;
  }

  fileExpect(vm.runInNewContext("['1']")).toStrictEqual(['1']);
  fileExpect(vm.runInNewContext('({ x: 1 })')).toStrictEqual({ x: 1 });
  fileExpect(vm.runInNewContext("[, '1']")).not.toStrictEqual([undefined, '1']);
  fileExpect(
    vm.runInNewContext('new (class Point { x = 1 })()'),
  ).not.toStrictEqual(new Point());
  fileExpect(new Point()).not.toStrictEqual({ x: 1 });
  fileExpect({ x: undefined }).not.toStrictEqual({});
});

/**
 * Regression for https://github.com/web-infra-dev/rstest/issues/1376: the
 * file-level `expect` is a build-once singleton, so a reference (or a
 * value-copied `expect.poll`/`.soft`) captured in a module shared under
 * `isolate: false` always tracks the running file — while the per-test local
 * expect stays a pinned per-test instance.
 */
describe('file-level expect singleton (isolate: false)', () => {
  it('keeps a stable identity across files', () => {
    publishFile('/f1', 't1');
    const first = createFileExpect(() => {});
    publishFile('/f2', 't2');
    const second = createFileExpect(() => {});

    expect(second).toBe(first);
  });

  it('attributes a captured reference to the running file', () => {
    publishFile('/f1', 't1');
    const captured = createFileExpect(() => {});

    // File 2 becomes the running file; the same captured reference must
    // resolve file 2's current test and testPath.
    publishFile('/f2', 't2');
    createFileExpect(() => {});

    const attributed = util.flag(
      captured(1) as unknown as object,
      'vitest-test',
    ) as TestCase;
    expect(attributed.name).toBe('t2');
    // `getState().testPath` is normalized to OS-native separators (#1465).
    expect(captured.getState().testPath).toBe(toNativePath('/f2'));
  });

  it('resets per-file bookkeeping between files', () => {
    publishFile('/f1', 't1');
    const fileExpect = createFileExpect(() => {});
    fileExpect.setState({ assertionCalls: 7, isExpectingAssertions: true });

    publishFile('/f2', 't2');
    createFileExpect(() => {});

    expect(fileExpect.getState().assertionCalls).toBe(0);
    expect(fileExpect.getState().isExpectingAssertions).toBe(false);
  });

  it('restores the live testPath getter pinned by a previous test', () => {
    publishFile('/f1', 't1');
    const fileExpect = createFileExpect(() => {});
    // The runner pins `testPath` to a plain value per test (beforeRunTest).
    fileExpect.setState({ testPath: '/f1' });

    publishFile('/f2', 't2');
    createFileExpect(() => {});

    const state = fileExpect.getState();
    expect(state.testPath).toBe(toNativePath('/f2'));

    publishFile('/f3', 't3');
    expect(state.testPath).toBe(toNativePath('/f3'));
  });

  it('keeps the per-test local expect pinned (concurrent isolation)', () => {
    publishFile('/f2', 't2');
    const fileExpect = createFileExpect(() => {});
    const localExpect = createExpect({
      getWorkerState: () => ({ testPath: '/f2' }) as WorkerState,
      getCurrentTest: () => fakeTest('local'),
    });

    const attributed = util.flag(
      localExpect(1) as unknown as object,
      'vitest-test',
    ) as TestCase;
    localExpect.setState({ assertionCalls: 3 });

    expect(attributed.name).toBe('local');
    expect(localExpect.getState().assertionCalls).toBe(3);
    // The file singleton's state is untouched by the local expect.
    expect(fileExpect.getState().assertionCalls).toBe(0);
  });

  it('matches primitives against constructors from the running VM realm', () => {
    const context = vm.createContext({});
    const runtimeGlobal = vm.runInContext('globalThis', context) as Record<
      string,
      unknown
    >;
    publishFile('/f1', 't1', false, runtimeGlobal);
    const fileExpect = createFileExpect(() => {});

    const stringMatcher = fileExpect.any(
      runtimeGlobal.String as StringConstructor,
    );
    const numberMatcher = fileExpect.any(
      runtimeGlobal.Number as NumberConstructor,
    );
    const objectMatcher = fileExpect.objectContaining({
      value: numberMatcher,
    });
    const boxedPrimitives = vm.runInContext(
      `[
        Object('value'),
        Object(42),
        Object(true),
        Object(42n),
        Object(Symbol('value')),
        new (class extends String {})('value'),
      ]`,
      context,
    ) as unknown[];

    expect(stringMatcher.asymmetricMatch('value')).toBe(true);
    expect(numberMatcher.asymmetricMatch(42)).toBe(true);
    expect(objectMatcher.asymmetricMatch({ value: 42 })).toBe(true);
    expect(
      fileExpect
        .any(runtimeGlobal.Object as ObjectConstructor)
        .asymmetricMatch(() => {}),
    ).toBe(false);
    expect(
      fileExpect
        .any(runtimeGlobal.Function as FunctionConstructor)
        .asymmetricMatch(
          vm.runInContext('Object.create(Function.prototype)', context),
        ),
    ).toBe(false);
    for (const [index, constructorName] of [
      'String',
      'Number',
      'Boolean',
      'BigInt',
      'Symbol',
      'String',
    ].entries()) {
      const matcher = fileExpect.any(
        runtimeGlobal[constructorName] as StringConstructor,
      );
      expect(matcher.asymmetricMatch(boxedPrimitives[index])).toBe(true);
    }
  });

  it('does not use the shared test deadline for concurrent tests', () => {
    let timeout: number | undefined;
    publishFile('/f2', 't2', true);
    const fileExpect = createFileExpect(() => {});
    registerElementExpect((_locator, options) => {
      timeout = options.getTimeout();
      return {};
    });

    (fileExpect as typeof fileExpect & ElementExpect).element('locator');

    expect(timeout).toBe(1000);
  });

  it('uses the pinned test deadline for concurrent assertions', () => {
    publishFile('/f2', 't2', true);
    const test = {
      timeout: 1000,
      startTime: Date.now() - 200,
      concurrent: true,
    } as unknown as TestCase;

    const timeout = getCurrentTestTimeout(test);

    expect(timeout).toBeGreaterThan(500);
    expect(timeout).toBeLessThanOrEqual(850);
  });
});

describe('expect.element timeout', () => {
  afterEach(() => {
    registerElementExpect(() => undefined);
  });

  it('caps the element timeout at the remaining test timeout', () => {
    let timeout: number | undefined;
    const startTime = Date.now() - 200;
    const localExpect = createExpect({
      getWorkerState: () =>
        ({
          runtimeConfig: { expect: { poll: { timeout: 1000 } } },
        }) as WorkerState,
      getCurrentTest: () =>
        ({ timeout: 1000, startTime }) as unknown as TestCase,
    });
    registerElementExpect((_locator, options) => {
      timeout = options.getTimeout();
      return {};
    });

    (localExpect as typeof localExpect & ElementExpect).element('locator');

    expect(timeout).toBeGreaterThan(500);
    expect(timeout).toBeLessThanOrEqual(850);
  });

  it('caps an explicit element timeout at the remaining test timeout', () => {
    let timeout: number | undefined;
    const startTime = Date.now() - 200;
    const localExpect = createExpect({
      getWorkerState: () =>
        ({
          runtimeConfig: { expect: { poll: { timeout: 1000 } } },
        }) as WorkerState,
      getCurrentTest: () =>
        ({ timeout: 1000, startTime }) as unknown as TestCase,
    });
    registerElementExpect((_locator, options) => {
      timeout = options.getTimeout(5000);
      return {};
    });

    (localExpect as typeof localExpect & ElementExpect).element('locator');

    expect(timeout).toBeGreaterThan(500);
    expect(timeout).toBeLessThanOrEqual(850);
  });

  it('caps an explicit zero element timeout at the remaining test timeout', () => {
    let timeout: number | undefined;
    const startTime = Date.now() - 200;
    const localExpect = createExpect({
      getWorkerState: () =>
        ({
          runtimeConfig: { expect: { poll: { timeout: 1000 } } },
        }) as WorkerState,
      getCurrentTest: () =>
        ({ timeout: 1000, startTime }) as unknown as TestCase,
    });
    registerElementExpect((_locator, options) => {
      timeout = options.getTimeout(0);
      return {};
    });

    (localExpect as typeof localExpect & ElementExpect).element('locator');

    expect(timeout).toBeGreaterThan(500);
    expect(timeout).toBeLessThanOrEqual(850);
  });

  it('uses the poll timeout when the test timeout is disabled', () => {
    let timeout: number | undefined;
    const localExpect = createExpect({
      getWorkerState: () =>
        ({
          runtimeConfig: { expect: { poll: { timeout: 5000 } } },
        }) as WorkerState,
      getCurrentTest: () =>
        ({ timeout: 0, startTime: Date.now() }) as unknown as TestCase,
    });
    registerElementExpect((_locator, options) => {
      timeout = options.getTimeout();
      return {};
    });

    (localExpect as typeof localExpect & ElementExpect).element('locator');

    expect(timeout).toBe(5000);
  });

  it('caps the element timeout at the configured poll timeout', () => {
    let timeout: number | undefined;
    const localExpect = createExpect({
      getWorkerState: () =>
        ({
          runtimeConfig: { expect: { poll: { timeout: 5000 } } },
        }) as WorkerState,
      getCurrentTest: () =>
        ({
          timeout: 10000,
          startTime: Date.now() - 200,
        }) as unknown as TestCase,
    });
    registerElementExpect((_locator, options) => {
      timeout = options.getTimeout();
      return {};
    });

    (localExpect as typeof localExpect & ElementExpect).element('locator');

    expect(timeout).toBe(5000);
  });

  it('uses the poll timeout when no test context is available', () => {
    let timeout: number | undefined;
    const localExpect = createExpect({
      getWorkerState: () =>
        ({
          runtimeConfig: { expect: { poll: { timeout: 5000 } } },
        }) as WorkerState,
      getCurrentTest: () => undefined,
    });
    registerElementExpect((_locator, options) => {
      timeout = options.getTimeout();
      return {};
    });

    (localExpect as typeof localExpect & ElementExpect).element('locator');

    expect(timeout).toBe(5000);
  });

  it('keeps short test timeouts usable', () => {
    let timeout: number | undefined;
    const localExpect = createExpect({
      getWorkerState: () =>
        ({
          runtimeConfig: { expect: { poll: { timeout: 5000 } } },
        }) as WorkerState,
      getCurrentTest: () =>
        ({
          timeout: 100,
          startTime: Date.now(),
        }) as unknown as TestCase,
    });
    registerElementExpect((_locator, options) => {
      timeout = options.getTimeout();
      return {};
    });

    (localExpect as typeof localExpect & ElementExpect).element('locator');

    expect(timeout).toBeGreaterThan(1);
    expect(timeout).toBeLessThanOrEqual(100);
  });

  it('resolves the timeout when the matcher starts', () => {
    let getTimeout: (() => number) | undefined;
    const currentTest = {
      timeout: 1000,
      startTime: Date.now() - 200,
    } as unknown as TestCase;
    const localExpect = createExpect({
      getWorkerState: () =>
        ({
          runtimeConfig: { expect: { poll: { timeout: 5000 } } },
        }) as WorkerState,
      getCurrentTest: () => currentTest,
    });
    registerElementExpect((_locator, options) => {
      getTimeout = options.getTimeout;
      return {};
    });

    (localExpect as typeof localExpect & ElementExpect).element('locator');
    currentTest.startTime = Date.now() - 900;

    expect(getTimeout).toBeDefined();
    if (!getTimeout) {
      throw new Error('element timeout resolver was not captured');
    }
    expect(getTimeout()).toBeLessThan(200);
  });

  it('reports an unused poll without starting it', () => {
    const currentTest = fakeTest('unused poll');
    const localExpect = createExpect({
      getWorkerState: () => ({ runtimeConfig: {} }) as WorkerState,
      getCurrentTest: () => currentTest,
    });
    const callback = rs.fn();

    void localExpect.poll(callback).toBe(true);

    expect(currentTest.onFinished[0]).toThrow('was not awaited');
    expect(callback).not.toHaveBeenCalled();
  });

  it('caps an implicit poll timeout at the remaining test timeout', async () => {
    setRealTimers();
    const localExpect = createExpect({
      getWorkerState: () =>
        ({
          runtimeConfig: { expect: { poll: { timeout: 5000 } } },
        }) as WorkerState,
      getCurrentTest: () =>
        ({
          timeout: 1000,
          startTime: Date.now() - 1000,
        }) as unknown as TestCase,
    });

    let error: unknown;
    try {
      await localExpect
        .poll(() => {
          throw new Error('not ready');
        })
        .toBe(true);
    } catch (caught) {
      error = caught;
    }

    expect(error).toHaveProperty('message', 'Matcher did not succeed in 1ms');
  });

  it('resolves an implicit poll timeout when the matcher starts', async () => {
    setRealTimers();
    const currentTest = {
      timeout: 1000,
      startTime: Date.now(),
    } as unknown as TestCase;
    const localExpect = createExpect({
      getWorkerState: () =>
        ({
          runtimeConfig: { expect: { poll: { timeout: 5000 } } },
        }) as WorkerState,
      getCurrentTest: () => currentTest,
    });
    const pending = localExpect.poll(() => {
      throw new Error('not ready');
    });
    currentTest.startTime = Date.now() - 1000;

    let error: unknown;
    try {
      await pending.toBe(true);
    } catch (caught) {
      error = caught;
    }

    expect(error).toHaveProperty('message', 'Matcher did not succeed in 1ms');
  });
});

it('compares cross-realm binary values by their bytes', () => {
  publishFile('/f1', 't1');
  const fileExpect = createFileExpect(() => {});
  const foreignBuffer = vm.runInNewContext('Uint8Array.of(1, 2).buffer');
  const foreignView = vm.runInNewContext(
    'new DataView(Uint8Array.of(9, 1, 2, 9).buffer, 1, 2)',
  );
  for (const [foreign, equal, different, shorter] of [
    [
      foreignBuffer,
      Uint8Array.of(1, 2).buffer,
      Uint8Array.of(1, 3).buffer,
      new ArrayBuffer(1),
    ],
    [
      foreignView,
      new DataView(Uint8Array.of(1, 2).buffer),
      new DataView(Uint8Array.of(1, 3).buffer),
      new DataView(new ArrayBuffer(1)),
    ],
  ]) {
    fileExpect(foreign).toStrictEqual(equal);
    fileExpect(equal).toStrictEqual(foreign);
    fileExpect(foreign).not.toStrictEqual(different);
    fileExpect(different).not.toStrictEqual(foreign);
    fileExpect(foreign).not.toStrictEqual(shorter);
    fileExpect({ value: foreign }).not.toStrictEqual({ value: different });
  }
});

it('does not treat an ArrayBuffer toStringTag as a buffer brand', () => {
  publishFile('/f1', 't1');
  const fileExpect = createFileExpect(() => {});
  const value = { [Symbol.toStringTag]: 'ArrayBuffer', value: 1 };
  fileExpect(value).toStrictEqual({ ...value });
  fileExpect(value).not.toStrictEqual({ ...value, value: 2 });
  fileExpect({ nested: value }).toStrictEqual({ nested: { ...value } });
});

it('compares binary brands independently of overridden tags', () => {
  publishFile('/f1', 't1');
  const fileExpect = createFileExpect(() => {});
  for (const [source, differentSource] of [
    ['Uint8Array.of(1).buffer', 'Uint8Array.of(2).buffer'],
    [
      'new DataView(Uint8Array.of(9, 1, 9).buffer, 1, 1)',
      'new DataView(Uint8Array.of(9, 2, 9).buffer, 1, 1)',
    ],
  ]) {
    const foreign = vm.runInNewContext(
      `Object.defineProperty(${source}, Symbol.toStringTag, { value: 'Binary' })`,
    );
    const equal = vm.runInNewContext(
      `Object.defineProperty(${source}, Symbol.toStringTag, { value: 'Binary' })`,
    );
    const different = vm.runInNewContext(
      `Object.defineProperty(${differentSource}, Symbol.toStringTag, { value: 'Binary' })`,
    );
    fileExpect(foreign).toStrictEqual(equal);
    fileExpect(foreign).not.toStrictEqual(different);
  }
});

it('does not treat a byteLength property as a binary brand', () => {
  publishFile('/f1', 't1');
  const fileExpect = createFileExpect(() => {});
  const value = { byteLength: 1, nested: { value: 1 } };
  fileExpect(value).toStrictEqual({ byteLength: 1, nested: { value: 1 } });
  fileExpect(value).not.toStrictEqual({ byteLength: 1, nested: { value: 2 } });
  const foreign = vm.runInNewContext(
    "Object.defineProperty(Uint8Array.of(1, 2).buffer, 'byteLength', { value: 99 })",
  );
  fileExpect(foreign).toStrictEqual(Uint8Array.of(1, 2).buffer);
  fileExpect(foreign).not.toStrictEqual(Uint8Array.of(1, 3).buffer);
});

it('compares proxies that reject the binary candidate check', () => {
  publishFile('/f1', 't1');
  const fileExpect = createFileExpect(() => {});
  const handler: ProxyHandler<{ value: number }> = {
    has(target, key) {
      if (key === 'byteLength') {
        throw new Error('unexpected binary probe');
      }
      return Reflect.has(target, key);
    },
  };
  const value = new Proxy({ value: 1 }, handler);
  fileExpect(value).toStrictEqual(new Proxy({ value: 1 }, handler));
  fileExpect(value).not.toStrictEqual(new Proxy({ value: 2 }, handler));
});
