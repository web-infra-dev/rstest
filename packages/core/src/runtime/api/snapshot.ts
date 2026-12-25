/**
 * This method is modified based on source found in
 * https://github.com/vitest-dev/vitest/blob/e8ce94cfb5520a8b69f9071cc5638a53129130d6/packages/vitest/src/integrations/snapshot/chai.ts
 *
 * MIT License
 *
 * Copyright (c) 2021-Present VoidZero Inc. and Vitest contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 */
import type { ChaiPlugin } from '@vitest/expect';
import { equals, iterableEquality, subsetEquality } from '@vitest/expect';
import {
  addSerializer,
  getSerializers,
  SnapshotClient,
  stripSnapshotIndentation,
} from '@vitest/snapshot';
import type {
  Assertion,
  DiffSnapshotOptions,
  TestCase,
  WorkerState,
} from '../../types';
import { getTaskNameWithPrefix } from '../../utils/helper';
import { fileContext } from '../fileContext';
import { formatDiffSnapshot } from './diffSnapshot';

export const isolateSnapshotSerializers = (): (() => void) => {
  const serializers = getSerializers().slice();
  return () => {
    // addSerializer replaces the array, so restore the current registry rather
    // than mutating the array that existed before the file ran.
    const current = getSerializers();
    current.splice(0, current.length, ...serializers);
  };
};

function recordAsyncExpect(
  _test: any,
  promise: Promise<any>,
  assertion: string,
  error: Error,
): Promise<any> {
  const test = _test as TestCase | undefined;
  // record promise for test, that resolves before test ends
  if (test && promise instanceof Promise) {
    // if promise is explicitly awaited, remove it from the list
    promise = promise.finally(() => {
      if (!test.promises) {
        return;
      }
      const index = test.promises.indexOf(promise);
      if (index !== -1) {
        test.promises.splice(index, 1);
      }
    });

    // record promise
    if (!test.promises) {
      test.promises = [];
    }
    test.promises.push(promise);

    let resolved = false;
    test.onFinished ??= [];
    test.onFinished.push(() => {
      if (!resolved) {
        const processor =
          (globalThis as any).__vitest_worker__?.onFilterStackTrace ||
          ((s: string) => s || '');
        const stack = processor(error.stack);
        console.warn(
          [
            `Promise returned by \`${assertion}\` was not awaited. `,
            'Rstest currently auto-awaits hanging assertions at the end of the test.',
            'Please remember to await the assertion.\n',
            stack,
          ].join(''),
        );
      }
    });

    return {
      then(onFulfilled, onRejected) {
        resolved = true;
        return promise.then(onFulfilled, onRejected);
      },
      catch(onRejected) {
        return promise.catch(onRejected);
      },
      finally(onFinally) {
        return promise.finally(onFinally);
      },
      [Symbol.toStringTag]: 'Promise',
    } satisfies Promise<any>;
  }

  return promise;
}

function createAssertionMessage(
  util: Chai.ChaiUtils,
  assertion: Assertion,
  hasArgs: boolean,
) {
  const not = util.flag(assertion, 'negate') ? 'not.' : '';
  const name = `${util.flag(assertion, '_name')}(${hasArgs ? 'expected' : ''})`;
  const promiseName = util.flag(assertion, 'promise');
  const promise = promiseName ? `.${promiseName}` : '';
  return `expect(actual)${promise}.${not}${name}`;
}

function getError(expected: () => void | Error, promise: string | undefined) {
  if (typeof expected !== 'function') {
    if (!promise) {
      throw new Error(
        `expected must be a function, received ${typeof expected}`,
      );
    }

    // when "promised", it receives thrown error
    return expected;
  }

  try {
    expected();
  } catch (e) {
    return e;
  }

  throw new Error("snapshot function didn't throw");
}

function getTestMeta(test: TestCase) {
  return {
    filepath: test.testPath,
    name: getTaskNameWithPrefix(test),
    testId: test.testId,
  };
}

/** Snapshot metadata for inline assertions reached outside a test context. */
function getFileMeta(name: string) {
  const { testPath, taskId } = fileContext().workerState;
  return {
    filepath: testPath,
    name,
    testId: String(taskId),
  };
}
/**
 * Attach this file's `SnapshotClient` to its worker state. Called once per
 * file by `createRstestRuntime` — the runner consumes it for `setup`/`finish`,
 * and the (build-once) snapshot chai plugin below resolves it at assert time.
 */
export const ensureSnapshotClient = (
  workerState: WorkerState,
): SnapshotClient => {
  workerState.snapshotClient ??= new SnapshotClient({
    isEqual: (received, expected) => {
      return equals(received, expected, [iterableEquality, subsetEquality]);
    },
  });
  return workerState.snapshotClient;
};

/**
 * Build the snapshot chai plugin. Installed once on the file-level `expect`
 * singleton; every assertion resolves the running file's worker state through
 * `fileContext()` at call time (the live-binding contract, see `../api`).
 */
export const SnapshotPlugin: () => ChaiPlugin = () => {
  function getSnapshotClient(): SnapshotClient {
    return ensureSnapshotClient(fileContext().workerState);
  }

  return (chai, utils) => {
    function getTest(obj: object) {
      const test = utils.flag(obj, 'vitest-test');
      return test as TestCase | undefined;
    }

    function getTestOrThrow(assertionName: string, obj: object) {
      const test = getTest(obj);
      if (!test) {
        throw new Error(
          `'${assertionName}' cannot be used without test context`,
        );
      }
      return test;
    }

    for (const key of ['matchSnapshot', 'toMatchSnapshot']) {
      utils.addMethod(
        chai.Assertion.prototype,
        key,
        function (
          this: Record<string, unknown>,
          properties?: object,
          hint?: string,
        ) {
          utils.flag(this, '_name', key);
          const isNot = utils.flag(this, 'negate');
          if (isNot) {
            throw new Error(`${key} cannot be used with "not"`);
          }
          const expected = utils.flag(this, 'object');
          const test = getTestOrThrow(key, this);
          if (typeof properties === 'string' && typeof hint === 'undefined') {
            hint = properties;
            properties = undefined;
          }
          const errorMessage = utils.flag(this, 'message');
          getSnapshotClient().assert({
            received: expected,
            message: hint,
            isInline: false,
            properties,
            errorMessage,
            ...getTestMeta(test),
          });
        },
      );
    }

    utils.addMethod(
      chai.Assertion.prototype,
      'toMatchDiffSnapshot',
      function (
        this: Assertion,
        after: unknown,
        options?: DiffSnapshotOptions,
        hint?: string,
      ) {
        utils.flag(this, '_name', 'toMatchDiffSnapshot');
        if (utils.flag(this, 'negate')) {
          throw new Error('toMatchDiffSnapshot cannot be used with "not"');
        }
        const test = getTestOrThrow('toMatchDiffSnapshot', this);
        const before = utils.flag(this, 'object');
        getSnapshotClient().assert({
          received: formatDiffSnapshot(before, after, options),
          message: hint,
          isInline: false,
          errorMessage: utils.flag(this, 'message'),
          ...getTestMeta(test),
        });
      },
    );

    utils.addMethod(
      chai.Assertion.prototype,
      'toMatchFileSnapshot',
      function (this: Assertion, file: string, hint?: string) {
        utils.flag(this, '_name', 'toMatchFileSnapshot');
        const isNot = utils.flag(this, 'negate');
        if (isNot) {
          throw new Error('toMatchFileSnapshot cannot be used with "not"');
        }
        const error = new Error('resolves');
        const expected = utils.flag(this, 'object');
        const test = getTestOrThrow('toMatchFileSnapshot', this);
        const errorMessage = utils.flag(this, 'message');

        const promise = getSnapshotClient().assertRaw({
          received: expected,
          message: hint,
          isInline: false,
          rawSnapshot: {
            file,
          },
          errorMessage,
          ...getTestMeta(test),
        });

        return recordAsyncExpect(
          test,
          promise,
          createAssertionMessage(utils, this, true),
          error,
        );
      },
    );

    utils.addMethod(
      chai.Assertion.prototype,
      'toMatchInlineSnapshot',
      function __INLINE_SNAPSHOT__(
        this: Record<string, unknown>,
        properties?: object,
        inlineSnapshot?: string,
        hint?: string,
      ) {
        utils.flag(this, '_name', 'toMatchInlineSnapshot');
        const isNot = utils.flag(this, 'negate');
        if (isNot) {
          throw new Error('toMatchInlineSnapshot cannot be used with "not"');
        }
        const test = getTest(this);

        const expected = utils.flag(this, 'object');
        const error = utils.flag(this, 'error');
        if (typeof properties === 'string') {
          hint = inlineSnapshot;
          inlineSnapshot = properties;
          properties = undefined;
        }
        if (inlineSnapshot) {
          inlineSnapshot = stripSnapshotIndentation(inlineSnapshot);
        }
        const errorMessage = utils.flag(this, 'message');

        getSnapshotClient().assert({
          received: expected,
          message: hint,
          isInline: true,
          properties,
          inlineSnapshot,
          error,
          errorMessage,
          ...(test ? getTestMeta(test) : getFileMeta('toMatchInlineSnapshot')),
        });
      },
    );
    utils.addMethod(
      chai.Assertion.prototype,
      'toThrowErrorMatchingSnapshot',
      function (this: Record<string, unknown>, hint?: string) {
        utils.flag(this, '_name', 'toThrowErrorMatchingSnapshot');
        const isNot = utils.flag(this, 'negate');
        if (isNot) {
          throw new Error(
            'toThrowErrorMatchingSnapshot cannot be used with "not"',
          );
        }
        const expected = utils.flag(this, 'object');
        const test = getTestOrThrow('toThrowErrorMatchingSnapshot', this);
        const promise = utils.flag(this, 'promise') as string | undefined;
        const errorMessage = utils.flag(this, 'message');
        getSnapshotClient().assert({
          received: getError(expected, promise),
          message: hint,
          errorMessage,
          ...getTestMeta(test),
        });
      },
    );
    utils.addMethod(
      chai.Assertion.prototype,
      'toThrowErrorMatchingInlineSnapshot',
      function __INLINE_SNAPSHOT__(
        this: Record<string, unknown>,
        inlineSnapshot: string,
        hint?: string,
      ) {
        const isNot = utils.flag(this, 'negate');
        if (isNot) {
          throw new Error(
            'toThrowErrorMatchingInlineSnapshot cannot be used with "not"',
          );
        }
        const test = getTest(this);

        const expected = utils.flag(this, 'object');
        const error = utils.flag(this, 'error');
        const promise = utils.flag(this, 'promise') as string | undefined;
        const errorMessage = utils.flag(this, 'message');

        if (inlineSnapshot) {
          inlineSnapshot = stripSnapshotIndentation(inlineSnapshot);
        }

        getSnapshotClient().assert({
          received: getError(expected, promise),
          message: hint,
          inlineSnapshot,
          isInline: true,
          error,
          errorMessage,
          ...(test
            ? getTestMeta(test)
            : getFileMeta('toThrowErrorMatchingInlineSnapshot')),
        });
      },
    );
    utils.addMethod(chai.expect, 'addSnapshotSerializer', addSerializer);
  };
};
