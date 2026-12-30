import { runInNewContext } from 'node:vm';
import type { SnapshotClient } from '@vitest/snapshot';
import { beforeEach, describe, expect, it } from '@rstest/core';
import { createRstestUtilities } from '../../../src/runtime/api/utilities';
import {
  type FileContext,
  setFileContext,
} from '../../../src/runtime/fileContext';
import { getRealNow, setRealTimers } from '../../../src/runtime/realTimers';
import { createRunner } from '../../../src/runtime/runner';
import { runtimeAPI } from '../../../src/runtime/runner/runtime';
import type { TaskContext } from '../../../src/runtime/worker/taskContext';
import type {
  RawTestResult,
  RetryConfig,
  Rstest,
  RuntimeConfig,
  SerializedError,
  WorkerState,
} from '../../../src/types';

const runRetryFixture = async (
  register: (
    utilities: Awaited<ReturnType<typeof createRstestUtilities>>,
  ) => void,
  retryConfig: RetryConfig = 0,
): Promise<RawTestResult[]> => {
  const snapshotClient = {
    setup: async () => {},
    finish: async () => ({}),
    skipTest: () => {},
    clearTest: () => {},
    getSnapshotState: () => ({}),
  } as unknown as SnapshotClient;

  const workerState = {
    project: 'test',
    projectRoot: process.cwd(),
    rootPath: process.cwd(),
    runtimeConfig: {
      maxConcurrency: 5,
      testTimeout: 5000,
      hookTimeout: 5000,
      retry: retryConfig,
      repeats: 0,
      sequence: { hooks: 'stack' },
      expect: { poll: { interval: 50, timeout: 1000 } },
    } as RuntimeConfig,
    taskId: 0,
    buildId: 0,
    outputModule: false,
    environment: 'node',
    testPath: __filename,
    distPath: __filename,
    snapshotClient,
    snapshotOptions: {},
  } as WorkerState;

  const taskContext: TaskContext = {
    getCurrent: () => undefined,
    run: (_task, fn) => fn(),
    setFallback: () => {},
  };

  const { runner } = createRunner({ workerState, taskContext });
  const utilities = await createRstestUtilities();
  register(utilities);
  await runner.prepareTests(__filename);

  const results: RawTestResult[] = [];
  await runner.runTests(
    __filename,
    {
      onTestCaseResult: async (result) => {
        results.push(result);
      },
      getCountOfFailedTests: async () => 0,
    },
    { rs: utilities, rstest: utilities } as unknown as Rstest,
  );
  return results;
};

describe('retry object configuration', () => {
  beforeEach(() => {
    setRealTimers();
  });

  it('retries up to count and sanitizes invalid counts', async () => {
    let flakyAttempts = 0;
    let negativeAttempts = 0;
    let fractionalAttempts = 0;

    const results = await runRetryFixture(() => {
      runtimeAPI.it('passes on second retry', { retry: { count: 2 } }, () => {
        flakyAttempts++;
        if (flakyAttempts < 3) {
          throw new Error(`attempt ${flakyAttempts}`);
        }
      });

      runtimeAPI.it(
        'treats negative count as zero',
        { retry: { count: -2 } },
        () => {
          negativeAttempts++;
          throw new Error('fail immediately');
        },
      );

      runtimeAPI.it(
        'floors fractional count',
        { retry: { count: 1.9 } },
        () => {
          fractionalAttempts++;
          throw new Error(`fractional ${fractionalAttempts}`);
        },
      );
    });

    expect(results[0]?.status).toBe('passed');
    expect(results[0]?.retryCount).toBe(2);
    expect(results[0]?.retryErrors?.map((e) => e.message)).toEqual([
      'attempt 1',
      'attempt 2',
    ]);

    expect(results[1]?.status).toBe('failed');
    expect(results[1]?.retryCount).toBe(0);
    expect(negativeAttempts).toBe(1);

    expect(results[2]?.status).toBe('failed');
    expect(results[2]?.retryCount).toBe(1);
    expect(fractionalAttempts).toBe(2);
  });

  it('waits delay ms via real timers even with fake timers active and skips delay after final failure', async () => {
    const attemptTimes: number[] = [];
    const fakeTimes: number[] = [];
    const fakeTimersStates: boolean[] = [];
    let activeUtilities:
      Awaited<ReturnType<typeof createRstestUtilities>> | undefined;

    let results: RawTestResult[];
    let finishedAt: number;
    try {
      results = await runRetryFixture((utilities) => {
        activeUtilities = utilities;
        runtimeAPI.it(
          'retries with delay while fake timers are enabled',
          { retry: { count: 2, delay: 25 } },
          () => {
            if (attemptTimes.length === 0) {
              utilities.useFakeTimers({ now: 0 });
            }
            fakeTimersStates.push(utilities.isFakeTimers());
            attemptTimes.push(getRealNow());
            fakeTimes.push(Date.now());
            throw new Error('always fails');
          },
        );
        runtimeAPI.it(
          'does not wait delay after final failure when count is 0',
          { retry: { count: 0, delay: 5000 } },
          () => {
            throw new Error('no retries');
          },
        );
      });
      finishedAt = getRealNow();
      expect(activeUtilities?.isFakeTimers()).toBe(true);
    } finally {
      activeUtilities?.useRealTimers();
    }

    expect(results[0]?.status).toBe('failed');
    expect(results[0]?.retryCount).toBe(2);
    expect(attemptTimes).toHaveLength(3);
    expect(fakeTimersStates).toEqual([true, true, true]);
    expect(fakeTimes).toEqual([0, 0, 0]);
    expect(attemptTimes[1]! - attemptTimes[0]!).toBeGreaterThanOrEqual(20);
    expect(attemptTimes[2]! - attemptTimes[1]!).toBeGreaterThanOrEqual(20);
    expect(finishedAt - attemptTimes[2]!).toBeLessThan(1000);

    expect(results[1]?.status).toBe('failed');
    expect(results[1]?.retryCount).toBe(0);
  });

  it('handles RegExp condition with stateful g/y flags and cross-realm RegExp', async () => {
    let statefulAttempts = 0;
    let nonMatchAttempts = 0;
    let crossRealmAttempts = 0;
    const globalRegex = /transient/g;
    const crossRealmRegex = runInNewContext('/ECONNRESET/i') as RegExp;

    const results = await runRetryFixture(() => {
      runtimeAPI.it(
        'resets stateful global regex lastIndex across attempts',
        { retry: { count: 2, condition: globalRegex } },
        () => {
          statefulAttempts++;
          if (statefulAttempts < 3) {
            throw new Error('transient network error');
          }
        },
      );

      runtimeAPI.it(
        'stops immediately when regex does not match',
        { retry: { count: 3, delay: 5000, condition: /transient/i } },
        () => {
          nonMatchAttempts++;
          throw new Error('fatal logic bug');
        },
      );

      runtimeAPI.it(
        'supports cross-realm RegExp conditions',
        { retry: { count: 1, condition: crossRealmRegex } },
        () => {
          crossRealmAttempts++;
          if (crossRealmAttempts === 1) {
            throw new Error('socket econnreset');
          }
        },
      );
    });

    expect(results[0]?.status).toBe('passed');
    expect(results[0]?.retryCount).toBe(2);
    expect(statefulAttempts).toBe(3);

    expect(results[1]?.status).toBe('failed');
    expect(results[1]?.retryCount).toBe(0);
    expect(nonMatchAttempts).toBe(1);

    expect(results[2]?.status).toBe('passed');
    expect(results[2]?.retryCount).toBe(1);
    expect(crossRealmAttempts).toBe(2);
  });

  it('evaluates function condition with SerializedError and stops dynamically', async () => {
    const observedErrors: SerializedError[] = [];
    let attempt = 0;

    const results = await runRetryFixture(() => {
      runtimeAPI.it(
        'stops retrying once error stops matching predicate',
        {
          retry: {
            count: 3,
            condition: (error) => {
              observedErrors.push(error);
              return error.message.includes('retryable');
            },
          },
        },
        () => {
          attempt++;
          if (attempt === 1) {
            throw new Error('retryable timeout');
          }
          throw new TypeError('permanent failure');
        },
      );
    });

    expect(attempt).toBe(2);
    expect(results[0]?.status).toBe('failed');
    expect(results[0]?.retryCount).toBe(1);
    expect(observedErrors).toHaveLength(2);
    expect(observedErrors[0]).toMatchObject({
      name: 'Error',
      message: 'retryable timeout',
    });
    expect(observedErrors[1]).toMatchObject({
      name: 'TypeError',
      message: 'permanent failure',
    });
  });

  it('reports predicate errors without aborting afterAll or subsequent tests', async () => {
    const events: string[] = [];

    const results = await runRetryFixture(() => {
      runtimeAPI.describe('suite with throwing retry condition', () => {
        runtimeAPI.afterAll(() => {
          events.push('afterAll');
        });

        runtimeAPI.it(
          'stops retrying when condition throws',
          {
            retry: {
              count: 2,
              delay: 5000,
              condition: (error) => {
                events.push(`condition:${error.message}`);
                return Boolean(JSON.parse(error.message).retryable);
              },
            },
          },
          () => {
            events.push('first-test');
            throw new Error('plain text failure');
          },
        );

        runtimeAPI.it('still runs subsequent test', () => {
          events.push('second-test');
        });
      });
    });

    expect(events).toEqual([
      'first-test',
      'condition:plain text failure',
      'second-test',
      'afterAll',
    ]);
    expect(results).toHaveLength(2);
    expect(results[0]?.status).toBe('failed');
    expect(results[0]?.retryCount).toBe(0);
    expect(results[0]?.errors).toHaveLength(2);
    expect(results[0]?.errors?.[0]).toMatchObject({
      name: 'Error',
      message: 'plain text failure',
      retryCount: 0,
    });
    expect(results[0]?.errors?.[1]).toMatchObject({
      name: 'SyntaxError',
      retryCount: 0,
    });
    expect(results[1]?.status).toBe('passed');
  });

  it('uses whole-value override precedence: test > suite > config', async () => {
    let configAttempts = 0;
    let suiteAttempts = 0;
    let testOverrideAttempts = 0;
    let disabledAttempts = 0;

    const results = await runRetryFixture(
      () => {
        runtimeAPI.it('uses config retry condition', () => {
          configAttempts++;
          throw new Error('unmatched error');
        });

        runtimeAPI.describe(
          'suite override',
          { retry: { count: 2, condition: /suite-ok/ } },
          () => {
            runtimeAPI.it('inherits suite retry object', () => {
              suiteAttempts++;
              if (suiteAttempts === 1) {
                throw new Error('suite-ok');
              }
            });

            // Replaces suite retry completely — drops suite condition.
            runtimeAPI.it(
              'per-test retry replaces suite retry without merging condition',
              { retry: { count: 1 } },
              () => {
                testOverrideAttempts++;
                if (testOverrideAttempts === 1) {
                  throw new Error('different error');
                }
              },
            );

            runtimeAPI.it(
              'per-test retry count 0 disables retries',
              { retry: { count: 0 } },
              () => {
                disabledAttempts++;
                throw new Error('suite-ok');
              },
            );
          },
        );
      },
      { count: 3, condition: /config-only/ },
    );

    expect(results[0]?.status).toBe('failed');
    expect(results[0]?.retryCount).toBe(0);
    expect(configAttempts).toBe(1);

    expect(results[1]?.status).toBe('passed');
    expect(results[1]?.retryCount).toBe(1);
    expect(suiteAttempts).toBe(2);

    expect(results[2]?.status).toBe('passed');
    expect(results[2]?.retryCount).toBe(1);
    expect(testOverrideAttempts).toBe(2);

    expect(results[3]?.status).toBe('failed');
    expect(results[3]?.retryCount).toBe(0);
    expect(disabledAttempts).toBe(1);
  });

  it('applies retry object independently per repeat', async () => {
    let calls = 0;

    const results = await runRetryFixture(() => {
      runtimeAPI.it(
        'retries each repeat independently with condition',
        {
          repeats: 1,
          retry: { count: 1, condition: /transient/ },
        },
        ({ task }) => {
          calls++;
          if (task.retryCount === 0) {
            throw new Error('transient');
          }
        },
      );
    });

    expect(calls).toBe(4);
    expect(results[0]?.status).toBe('passed');
    expect(results[0]?.retryCount).toBe(2);
  });

  it('supports object retry with function condition in rs.setConfig / rs.getConfig / rs.resetConfig', async () => {
    let attempts = 0;
    const predicate = (error: SerializedError) =>
      error.message.includes('retry-me');

    const results = await runRetryFixture(
      (utilities) => {
        const input = { count: 2, delay: 0, condition: predicate };
        utilities.setConfig({ retry: input });
        // Mutating caller object or getConfig() return must stay detached.
        input.count = 0;
        const current = utilities.getConfig();
        expect(current.retry).toEqual({
          count: 2,
          delay: 0,
          condition: predicate,
        });
        if (typeof current.retry === 'object') {
          current.retry.count = 99;
        }
        expect(utilities.getConfig().retry).toEqual({
          count: 2,
          delay: 0,
          condition: predicate,
        });

        runtimeAPI.it('honors rs.setConfig object retry', () => {
          attempts++;
          if (attempts === 1) {
            throw new Error('retry-me');
          }
        });
      },
      { count: 1, delay: 10 },
    );

    expect(attempts).toBe(2);
    expect(results[0]?.status).toBe('passed');
    expect(results[0]?.retryCount).toBe(1);

    // Verify resetConfig restores detached initial retry object.
    const workerState = {
      runtimeConfig: {
        testTimeout: 1000,
        hookTimeout: 1000,
        clearMocks: false,
        resetMocks: false,
        restoreMocks: false,
        maxConcurrency: 5,
        retry: { count: 1, delay: 10, condition: /init/ },
        expect: { poll: { interval: 50, timeout: 1000 } },
      },
    } as WorkerState;
    setFileContext({ workerState } as FileContext);
    const utilities = await createRstestUtilities();
    utilities.setConfig({ retry: { count: 3, condition: predicate } });
    utilities.resetConfig();
    expect(utilities.getConfig().retry).toEqual({
      count: 1,
      delay: 10,
      condition: /init/,
    });
  });

  it('passes test.fails when failure comes from afterEach or onTestFinished', async () => {
    const results = await runRetryFixture(() => {
      runtimeAPI.it.fails('onTestFinished throws', ({ onTestFinished }) => {
        onTestFinished(() => {
          throw new Error('from onTestFinished');
        });
      });

      runtimeAPI.describe('with afterEach', () => {
        runtimeAPI.afterEach(() => {
          throw new Error('from afterEach');
        });
        runtimeAPI.it.fails('afterEach throws', () => {});
      });

      runtimeAPI.it.fails('neither body nor hooks throw', () => {});
    });

    expect(results[0]?.status).toBe('passed');
    expect(results[0]?.errors).toBeUndefined();
    expect(results[1]?.status).toBe('passed');
    expect(results[1]?.errors).toBeUndefined();
    expect(results[2]?.status).toBe('failed');
    expect(results[2]?.errors?.[0]?.message).toBe('Expect test to fail');
  });
});
