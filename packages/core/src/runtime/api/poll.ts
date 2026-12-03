/**
 * This method is modified based on source found in
 * https://github.com/vitest-dev/vitest/blob/e8ce94cfb5520a8b69f9071cc5638a53129130d6/packages/vitest/src/integrations/chai/poll.ts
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
import type { Assertion } from '@vitest/expect';
import { Assertion as ChaiAssertion, util } from 'chai';
import type {
  ExpectPollUnsupportedMatchers,
  RstestExpect,
  RuntimeConfig,
  TestCase,
} from '../../types';
import { SYNTHETIC_STACK_ERROR_MESSAGE } from '../../utils/constants';
import { getRealTimers } from '../realTimers';
import { getRemainingTestTimeout, TEST_TIMEOUT_BUFFER } from './timeout';
import { getBuiltRstestUtilities } from './utilities';

// These matchers are not supported because they don't make sense with poll.
// Locked to `ExpectPollUnsupportedMatchers` so type omission and runtime rejection cannot drift.
// `rejects` / `resolves` are handled separately in their own methods.
const unsupported: ReadonlySet<string> = new Set(
  Object.keys({
    // .poll retries matchers until they succeed, and snapshots always succeed
    // while the callback does not throw; use `rstest.waitFor` instead.
    matchSnapshot: true,
    toMatchSnapshot: true,
    toMatchInlineSnapshot: true,
    toThrowErrorMatchingSnapshot: true,
    toThrowErrorMatchingInlineSnapshot: true,
    // toThrow never succeeds because we retry the poll callback until it does not throw.
    throws: true,
    Throw: true,
    throw: true,
    toThrow: true,
    toThrowError: true,
  } satisfies Record<ExpectPollUnsupportedMatchers, true>),
);

export function createExpectPoll(
  expect: RstestExpect,
  getPollConfig: () => RuntimeConfig['expect']['poll'],
  getTestForTimeout: () => TestCase | undefined,
): RstestExpect['poll'] {
  return function poll(fn, options = {}) {
    const { message } = options;
    // @ts-expect-error private poll access
    const assertion = expect(null, message).withContext({
      poll: true,
    }) as Assertion;
    fn = fn.bind(assertion);
    // TODO: flag rstest
    const test = util.flag(assertion, 'vitest-test') as TestCase | undefined;
    if (!test) {
      throw new Error('expect.poll() must be called inside a test');
    }
    const getTimeout = (): number => {
      if (options.timeout !== undefined) {
        return options.timeout;
      }
      const defaults = getPollConfig();
      const timeoutTest = getTestForTimeout();
      return Math.min(
        defaults.timeout,
        (timeoutTest &&
          getRemainingTestTimeout(timeoutTest, TEST_TIMEOUT_BUFFER)) ??
          defaults.timeout,
      );
    };
    const proxy: any = new Proxy(assertion, {
      get(target, key, receiver) {
        const assertionFunction = Reflect.get(target, key, receiver);

        if (typeof assertionFunction !== 'function') {
          return assertionFunction instanceof ChaiAssertion
            ? proxy
            : assertionFunction;
        }

        if (key === 'assert') {
          return assertionFunction;
        }

        if (typeof key === 'string' && unsupported.has(key)) {
          throw new SyntaxError(
            `expect.poll() is not supported in combination with .${key}(). Use rstest.waitFor() if your assertion condition is unstable.`,
          );
        }

        return function (this: any, ...args: any[]) {
          const STACK_TRACE_ERROR = new Error(SYNTHETIC_STACK_ERROR_MESSAGE);
          // A poll can outlive its test (a test timeout shorter than the
          // poll's, a lost `Promise.race`). Its retries must not then move the
          // fake clock of a test that runs later.
          let testFinished = false;
          const promise = () =>
            new Promise<void>((resolve, reject) => {
              const timeout = getTimeout();
              const interval = options.interval ?? getPollConfig().interval;
              let intervalId: any;
              let lastError: any;
              // TODO: use timeout manager
              const check = async () => {
                try {
                  util.flag(assertion, '_name', key);
                  const obj = await fn();
                  util.flag(assertion, 'object', obj);
                  resolve(await assertionFunction.call(assertion, ...args));
                  getRealTimers().clearTimeout!(intervalId);
                  getRealTimers().clearTimeout!(timeoutId);
                } catch (err) {
                  lastError = err;
                  if (!util.flag(assertion, '_isLastPollAttempt')) {
                    intervalId = getRealTimers().setTimeout!(() => {
                      // Like `rstest.waitFor` and Vitest, move fake time
                      // forward between checks, so a value that a fake timer
                      // changes is seen before the poll times out.
                      const rstest = getBuiltRstestUtilities();
                      if (!testFinished && rstest?.isFakeTimers()) {
                        rstest.advanceTimersByTime(interval);
                      }
                      check();
                    }, interval);
                  }
                }
              };
              const timeoutId = getRealTimers().setTimeout!(() => {
                getRealTimers().clearTimeout!(intervalId);
                util.flag(assertion, '_isLastPollAttempt', true);
                const rejectWithCause = (cause: any) => {
                  reject(
                    copyStackTrace(
                      new Error(`Matcher did not succeed in ${timeout}ms`, {
                        cause,
                      }),
                      STACK_TRACE_ERROR,
                    ),
                  );
                };
                check()
                  .then(() => rejectWithCause(lastError))
                  .catch((e: unknown) => rejectWithCause(e));
              }, timeout);
              check();
            });
          let awaited = false;
          test.onFinished ??= [];
          test.onFinished.push(() => {
            testFinished = true;
            if (!awaited) {
              const negated = util.flag(assertion, 'negate') ? 'not.' : '';
              const assertionString = `expect.poll(assertion).${negated}${String(key)}()`;
              const error = new Error(
                `${assertionString} was not awaited. This assertion is asynchronous and must be awaited; otherwise, it is not executed to avoid unhandled rejections:\n\nawait ${assertionString}\n`,
              );
              throw copyStackTrace(error, STACK_TRACE_ERROR);
            }
          });
          let resultPromise: Promise<void> | undefined;
          // only .then is enough to check awaited, but we type this as `Promise<void>` in global types
          // so let's follow it
          return {
            then(onFulfilled, onRejected) {
              awaited = true;
              resultPromise ||= promise();
              return resultPromise.then(onFulfilled, onRejected);
            },
            catch(onRejected) {
              resultPromise ||= promise();
              return resultPromise.catch(onRejected);
            },
            finally(onFinally) {
              resultPromise ||= promise();
              return resultPromise.finally(onFinally);
            },
            [Symbol.toStringTag]: 'Promise',
          } satisfies Promise<void>;
        };
      },
    });
    return proxy;
  };
}

function copyStackTrace(target: Error, source: Error) {
  if (source.stack !== undefined) {
    target.stack = source.stack.replace(source.message, target.message);
  }
  return target;
}
