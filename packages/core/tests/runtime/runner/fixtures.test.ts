import { describe, expect, it } from '@rstest/core';
import {
  createFixtureResolver,
  emptyFixtureResolver,
  FileFixtureManager,
  cleanupWorkerFixtures,
  normalizeFixtures,
  normalizeNamedFixture,
} from '../../../src/runtime/runner/fixtures';
import { registerWorkerCleanup } from '../../../src/runtime/runner/workerCleanup';
import type { NormalizedFixtures } from '../../../src/types';

describe('worker cleanup callbacks', () => {
  it('runs registered callbacks when the worker scope is cleaned up', async () => {
    const events: string[] = [];
    registerWorkerCleanup(() => {
      events.push('cleanup');
    });

    await cleanupWorkerFixtures();

    expect(events).toEqual(['cleanup']);
  });

  it('includes all worker cleanup errors in the aggregate message', async () => {
    registerWorkerCleanup(() => {
      throw new Error('first cleanup failed');
    });
    registerWorkerCleanup(() => {
      throw new Error('second cleanup failed');
    });

    let error: unknown;
    try {
      await cleanupWorkerFixtures();
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({
      message: [
        'Failed to clean up worker resources.',
        'Worker cleanup failed: first cleanup failed',
        'Worker cleanup failed: second cleanup failed',
      ].join('\n'),
    });
  });
});

describe('normalizeFixtures', () => {
  it('treats a single-function tuple as a fixture function', () => {
    const fixtureFn = () => {};
    const result = normalizeFixtures({ a: [fixtureFn] } as any);
    expect(result.a).toMatchObject({ isFn: true, value: fixtureFn });
  });

  it('parses the [value, options] tuple form', () => {
    const result = normalizeFixtures({ a: ['x', { auto: true }] } as any);
    expect(result.a).toMatchObject({
      isFn: false,
      value: 'x',
      options: { auto: true },
    });
  });

  it('wraps a plain value as a non-function fixture', () => {
    const result = normalizeFixtures({ a: 42 } as any);
    expect(result.a).toMatchObject({ isFn: false, value: 42 });
  });

  it('computes deps only for fixtures that exist in the set', () => {
    const aFn = ({ b }: any) => b;
    const result = normalizeFixtures({ a: [aFn], b: 1, c: 2 } as any);
    expect(result.a!.deps).toEqual(['b']);
  });

  it('ignores inherited Object properties when computing dependencies', () => {
    const fixtureFn = ({ constructor }: any) => constructor;
    const result = normalizeFixtures({ value: [fixtureFn] } as any);

    expect(result.value!.deps).toEqual([]);
  });

  it('merges extendFixtures with local fixtures taking precedence', () => {
    const extend = { base: { isFn: false, value: 'base' } } as any;
    const result = normalizeFixtures({ a: 1 } as any, extend);
    expect(result.base).toEqual({ isFn: false, value: 'base' });
    expect(result.a).toMatchObject({ isFn: false, value: 1 });
  });
});

describe('normalizeNamedFixture', () => {
  it('normalizes a named fixture and its dependencies', () => {
    const base = normalizeFixtures({ base: 'base' } as any);
    const namedFixture = ({ base }: any) => `${base}:named`;

    const result = normalizeNamedFixture('value', namedFixture, base);

    expect(result.value).toMatchObject({
      deps: ['base'],
      isFn: true,
      mode: 'return',
      value: namedFixture,
    });
  });

  it('normalizes a plain return value', () => {
    const result = normalizeNamedFixture('value', 42);

    expect(result.value).toMatchObject({
      isFn: false,
      mode: 'return',
      value: 42,
    });
  });

  it('normalizes file-scoped fixtures and their dependencies', () => {
    const base = normalizeNamedFixture('base', 'base', {}, 'file');
    const result = normalizeNamedFixture(
      'value',
      ({ base }: any) => `${base}:value`,
      base,
      'file',
    );

    expect(result.value).toMatchObject({
      deps: ['base'],
      scope: 'file',
    });
  });

  it('rejects file fixtures that depend on test context', () => {
    expect(() =>
      normalizeNamedFixture('value', ({ task }: any) => task.name, {}, 'file'),
    ).toThrow(
      'The file-scoped fixture "value" cannot depend on test context "task".',
    );
  });

  it('rejects self-dependent file fixtures', () => {
    expect(() =>
      normalizeNamedFixture('value', ({ value }: any) => value, {}, 'file'),
    ).toThrow('Circular fixture dependency: value');
  });

  it('rejects overriding file-scoped fixtures', () => {
    const fixtures = normalizeNamedFixture('value', 1, {}, 'file');

    expect(() => normalizeNamedFixture('value', 2, fixtures)).toThrow(
      'The file-scoped fixture "value" cannot be overridden.',
    );
    expect(() => normalizeFixtures({ value: 2 } as any, fixtures)).toThrow(
      'The file-scoped fixture "value" cannot be overridden.',
    );
  });

  it.each([
    'base-url',
    '1value',
    '_useLocalExpect',
    'expect',
    'onTestFailed',
    'onTestFinished',
    'signal',
    'skip',
    'task',
  ])('rejects unsupported named fixture name %s', (name) => {
    expect(() => normalizeNamedFixture(name, 42)).toThrow(
      `Invalid named fixture name "${name}"`,
    );
  });
});

describe('normalizeFixtures param parsing (getFixtureUsedProps)', () => {
  it('skips dependency detection for an _-prefixed first param', () => {
    const fixtureFn = (_ctx: any) => {};
    const result = normalizeFixtures({ a: [fixtureFn] } as any);
    expect(result.a!.deps).toEqual([]);
  });

  it('throws when the first param is not destructured', () => {
    const fixtureFn = (ctx: any) => ctx;
    expect(() => normalizeFixtures({ a: [fixtureFn] } as any)).toThrow(
      /object destructuring pattern/,
    );
  });

  it('throws when a rest property is used', () => {
    const fixtureFn = ({ ...rest }: any) => rest;
    expect(() => normalizeFixtures({ a: [fixtureFn] } as any)).toThrow(
      /Rest property/,
    );
  });

  it('throws when a destructured fixture has a default value', () => {
    const fixtureFn = Object.assign(() => {}, {
      toString: () => '({ value = "default" }, use) => use(value)',
    });
    expect(() =>
      normalizeFixtures({ a: [fixtureFn], value: 1 } as any),
    ).toThrow(/Default values are not supported/);
  });

  it('throws when the fixture context has a default value', () => {
    const fixtureFn = Object.assign(() => {}, {
      toString: () => '({ value } = {}, use) => use(value)',
    });
    expect(() =>
      normalizeFixtures({ a: [fixtureFn], value: 1 } as any),
    ).toThrow(/Default values are not supported/);
  });

  it('parses comments and aliases in destructured params', () => {
    const useFn = ({ foo /* inline */, bar: renamedBar }: any) => [
      foo,
      renamedBar,
    ];
    const result = normalizeFixtures({
      used: [useFn],
      foo: 1,
      bar: 2,
    } as any);
    expect([...(result.used!.deps ?? [])].sort()).toEqual(['bar', 'foo']);
  });
});

describe('createFixtureResolver', () => {
  const createResolver = (
    fixtures: NormalizedFixtures,
    context: object = {},
    cleanups: (() => Promise<void>)[] = [],
  ) => createFixtureResolver(fixtures, context, cleanups, {});

  it('starts file fixture setup inside the requesting setup wrapper', async () => {
    let setupStarted = false;
    const fixtures = normalizeNamedFixture(
      'value',
      () => {
        setupStarted = true;
        return 'value';
      },
      {},
      'file',
    );
    const fileFixtureManager = new FileFixtureManager();
    const resolver = createFixtureResolver(fixtures, {}, [], {
      fileFixtureManager,
      runNamedFixtureSetup: async (setup) => {
        expect(setupStarted).toBe(false);
        return setup();
      },
    });

    await resolver.resolveTestFixtures(({ value }: any) => value);

    expect(setupStarted).toBe(true);
  });

  it('shares file-scoped fixture setup and cleans it up after all tests', async () => {
    const events: string[] = [];
    let finishSetup: (() => void) | undefined;
    const setupCanFinish = new Promise<void>((resolve) => {
      finishSetup = resolve;
    });
    const fixtures = normalizeNamedFixture(
      'value',
      async (_context: object, { onCleanup }: any) => {
        events.push(`setup:${Object.keys(_context).join(',')}`);
        onCleanup(() => {
          events.push('cleanup');
        });
        await setupCanFinish;
        return 'value';
      },
      {},
      'file',
    );
    const fileFixtureManager = new FileFixtureManager();
    const firstContext: Record<string, any> = {};
    const secondContext: Record<string, any> = {};
    const firstResolver = createFixtureResolver(fixtures, firstContext, [], {
      fileFixtureManager,
    });
    const secondResolver = createFixtureResolver(fixtures, secondContext, [], {
      fileFixtureManager,
    });

    const first = firstResolver.resolveTestFixtures(({ value }: any) => value);
    const second = secondResolver.resolveTestFixtures(
      ({ value }: any) => value,
    );
    await Promise.resolve();
    finishSetup!();
    await Promise.all([first, second]);

    expect(firstContext.value).toBe('value');
    expect(secondContext.value).toBe('value');
    expect(events).toEqual(['setup:']);

    await fileFixtureManager.cleanup();
    expect(events).toEqual(['setup:', 'cleanup']);
  });

  it('cleans up dependent file fixtures in reverse order', async () => {
    const events: string[] = [];
    const base = normalizeNamedFixture(
      'base',
      (_context: object, { onCleanup }: any) => {
        onCleanup(() => events.push('base'));
        return 'base';
      },
      {},
      'file',
    );
    const fixtures = normalizeNamedFixture(
      'value',
      ({ base }: any, { onCleanup }: any) => {
        onCleanup(() => events.push('value'));
        return `${base}:value`;
      },
      base,
      'file',
    );
    const fileFixtureManager = new FileFixtureManager();
    const resolver = createFixtureResolver(fixtures, {}, [], {
      fileFixtureManager,
    });

    await resolver.resolveTestFixtures(({ value }: any) => value);
    await fileFixtureManager.cleanup();

    expect(events).toEqual(['value', 'base']);
  });

  it('waits for file cleanup registered after fixture setup times out', async () => {
    let continueSetup: (() => void) | undefined;
    const events: string[] = [];
    const fixtures = normalizeNamedFixture(
      'value',
      async (_context: object, { onCleanup }: any) => {
        await new Promise<void>((resolve) => {
          continueSetup = resolve;
        });
        onCleanup(() => {
          events.push('cleanup');
        });
        return 'value';
      },
      {},
      'file',
    );
    const fileFixtureManager = new FileFixtureManager();
    const resolver = createFixtureResolver(fixtures, {}, [], {
      fileFixtureManager,
      runNamedFixtureSetup: async (setup) => {
        void setup();
        throw new Error('fixture setup timed out');
      },
    });

    await expect(
      resolver.resolveTestFixtures(({ value }: any) => value),
    ).rejects.toThrow('fixture setup timed out');

    const cleanup = fileFixtureManager.cleanup();
    continueSetup!();
    await cleanup;

    expect(events).toEqual(['cleanup']);
  });

  it('cancels a hook waiting for shared file fixture setup', async () => {
    let finishSetup: (() => void) | undefined;
    const setupCanFinish = new Promise<void>((resolve) => {
      finishSetup = resolve;
    });
    const events: string[] = [];
    const fixtures = normalizeNamedFixture(
      'value',
      async (_context: object, { onCleanup }: any) => {
        onCleanup(() => {
          events.push('cleanup');
        });
        await setupCanFinish;
        events.push('setup');
        return 'value';
      },
      {},
      'file',
    );
    const fileFixtureManager = new FileFixtureManager();
    const context: Record<string, unknown> = {};
    const resolver = createFixtureResolver(fixtures, context, [], {
      fileFixtureManager,
    });

    const resolution = resolver.resolveHookFixtures(
      ({ value }) => value,
      context,
    );
    await Promise.resolve();
    const cancellation = resolver.cancelPendingFixtures();

    expect(cancellation).toBeDefined();
    await expect(cancellation?.teardownStarted).resolves.toBeUndefined();
    await expect(resolution).resolves.toEqual({ status: 'skipped' });
    expect(context).toEqual({});

    finishSetup!();
    await fileFixtureManager.cleanup();
    expect(events).toEqual(['setup', 'cleanup']);
  });

  it('cleans ready file fixtures while unrelated setup is pending', async () => {
    let finishSetup: (() => void) | undefined;
    const setupCanFinish = new Promise<void>((resolve) => {
      finishSetup = resolve;
    });
    let notifyReadyCleanup: (() => void) | undefined;
    const readyCleanup = new Promise<void>((resolve) => {
      notifyReadyCleanup = resolve;
    });
    const events: string[] = [];
    const readyFixtures = normalizeNamedFixture(
      'ready',
      (_context: object, { onCleanup }: any) => {
        onCleanup(() => {
          events.push('ready:cleanup');
          notifyReadyCleanup!();
        });
        return 'ready';
      },
      {},
      'file',
    );
    const fixtures = normalizeNamedFixture(
      'pending',
      async () => {
        await setupCanFinish;
        events.push('pending:setup');
        return 'pending';
      },
      readyFixtures,
      'file',
    );
    const fileFixtureManager = new FileFixtureManager();
    const readyResolver = createFixtureResolver(fixtures, {}, [], {
      fileFixtureManager,
    });
    const pendingResolver = createFixtureResolver(fixtures, {}, [], {
      fileFixtureManager,
    });

    await readyResolver.resolveTestFixtures(({ ready }: any) => ready);
    const pendingResolution = pendingResolver.resolveTestFixtures(
      ({ pending }: any) => pending,
    );
    await Promise.resolve();

    const cleanup = fileFixtureManager.cleanup();
    const cleanedBeforePending = await Promise.race([
      readyCleanup.then(() => true),
      new Promise<false>((resolve) => {
        setImmediate(() => resolve(false));
      }),
    ]);
    expect(cleanedBeforePending).toBe(true);
    expect(events).toEqual(['ready:cleanup']);

    finishSetup!();
    await pendingResolution;
    await cleanup;
    expect(events).toEqual(['ready:cleanup', 'pending:setup']);
  });

  it('does not resolve inherited Object properties as fixture dependencies', async () => {
    const fixtures = normalizeNamedFixture(
      'value',
      ({ constructor }: any) => constructor,
    );
    const context: Record<string, any> = () => {};
    const originalConstructor = context.constructor;
    const resolver = createResolver(fixtures, context);

    await resolver.resolveTestFixtures(({ value }: any) => value);

    expect(context.constructor).toBe(originalConstructor);
    expect(context.value).toBe(originalConstructor);
  });

  it.each(['name', 'length', 'arguments', 'caller'])(
    'supports named fixtures that overlap Function property %s',
    async (name) => {
      const fixtures = normalizeNamedFixture(name, () => 42);
      const context: Record<string, any> = () => {};
      const callback = Object.assign(() => {}, {
        toString: () => `({ ${name}: fixtureValue }) => {}`,
      });
      const resolver = createResolver(fixtures, context);

      await resolver.resolveTestFixtures(callback);

      expect(context[name]).toBe(42);
    },
  );

  it('resolves named fixtures and runs their cleanup', async () => {
    const events: string[] = [];
    const base = normalizeFixtures({ base: 'base' } as any);
    const fixtures = normalizeNamedFixture(
      'value',
      async ({ base, task }: any, { onCleanup }: any) => {
        events.push(`setup:${base}:${task.name}`);
        onCleanup(async () => {
          await Promise.resolve();
          events.push('cleanup');
        });
        return `${base}:value`;
      },
      base,
    );
    const context: Record<string, any> = {
      task: { name: 'named fixture test' },
    };
    const cleanups: (() => Promise<void>)[] = [];
    const resolver = createResolver(fixtures, context, cleanups);

    await resolver.resolveTestFixtures(({ value }: any) => value);

    expect(context.value).toBe('base:value');
    expect(events).toEqual(['setup:base:named fixture test']);
    expect(cleanups).toHaveLength(1);
    await cleanups[0]!();
    expect(events).toEqual(['setup:base:named fixture test', 'cleanup']);
  });

  it('wraps use-style fixture cleanup', async () => {
    const events: string[] = [];
    let cleanupWrapperCalls = 0;
    const fixtures = normalizeFixtures({
      value: [
        async (_context: any, use: any) => {
          events.push('setup');
          await use('value');
          events.push('cleanup');
        },
      ],
    } as any);
    const context: Record<string, any> = {};
    const cleanups: (() => Promise<void>)[] = [];
    const resolver = createFixtureResolver(fixtures, context, cleanups, {
      wrapNamedFixtureCleanup: (cleanup) => async () => {
        cleanupWrapperCalls++;
        await cleanup();
      },
    });

    await resolver.resolveTestFixtures(({ value }: any) => value);

    expect(context.value).toBe('value');
    expect(events).toEqual(['setup']);
    expect(cleanupWrapperCalls).toBe(0);
    await cleanups[0]!();
    expect(cleanupWrapperCalls).toBe(1);
    expect(events).toEqual(['setup', 'cleanup']);
  });

  it('rejects more than one cleanup for a named fixture', async () => {
    const fixtures = normalizeNamedFixture(
      'value',
      (_context: object, { onCleanup }: any) => {
        onCleanup(() => {});
        onCleanup(() => {});
        return 'value';
      },
    );
    const cleanups: (() => Promise<void>)[] = [];
    const resolver = createResolver(fixtures, {}, cleanups);

    await expect(
      resolver.resolveTestFixtures(({ value }: any) => value),
    ).rejects.toThrow('onCleanup can only be called once for fixture "value".');
    expect(cleanups).toHaveLength(1);
    await cleanups[0]!();
  });

  it('applies the named fixture setup wrapper only to tests', async () => {
    const fixtures = normalizeNamedFixture('value', () => 'value');
    const options = {
      runNamedFixtureSetup: async () => {
        throw new Error('test fixture setup timed out');
      },
    };

    const hookContext = {};
    const hookResolver = createFixtureResolver(
      fixtures,
      hookContext,
      [],
      options,
    );
    await expect(
      hookResolver.resolveHookFixtures(({ value }) => value, hookContext),
    ).resolves.toEqual({ status: 'resolved' });

    const testResolver = createFixtureResolver(fixtures, {}, [], options);
    await expect(
      testResolver.resolveTestFixtures(({ value }: any) => value),
    ).rejects.toThrow('test fixture setup timed out');
  });

  it('waits for cleanup registered after named fixture setup times out', async () => {
    let continueSetup: (() => void) | undefined;
    let finishCleanup: (() => void) | undefined;
    let notifyCleanupStarted: (() => void) | undefined;
    const cleanupCanFinish = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const cleanupStarted = new Promise<void>((resolve) => {
      notifyCleanupStarted = resolve;
    });
    const fixtures = normalizeNamedFixture(
      'value',
      async (_context: object, { onCleanup }: any) => {
        await new Promise<void>((resolve) => {
          continueSetup = resolve;
        });
        onCleanup(async () => {
          notifyCleanupStarted!();
          await cleanupCanFinish;
        });
        return 'value';
      },
    );
    const cleanups: (() => Promise<void>)[] = [];
    const resolver = createFixtureResolver(fixtures, {}, cleanups, {
      runNamedFixtureSetup: async (setup, onTimeout) => {
        void setup();
        onTimeout();
        throw new Error('fixture setup timed out');
      },
    });

    await expect(
      resolver.resolveTestFixtures(({ value }: any) => value),
    ).rejects.toThrow('fixture setup timed out');
    expect(cleanups).toHaveLength(1);

    const cleanup = cleanups[0]!();
    continueSetup!();
    await cleanupStarted;
    finishCleanup!();
    await expect(cleanup).resolves.toBeUndefined();
  });

  it('bounds waiting when timed-out setup never registers cleanup', async () => {
    const fixtures = normalizeNamedFixture(
      'value',
      () => new Promise<never>(() => {}),
    );
    const cleanups: (() => Promise<void>)[] = [];
    const resolver = createFixtureResolver(fixtures, {}, cleanups, {
      runNamedFixtureSetup: async (setup, onTimeout) => {
        void setup();
        onTimeout();
        throw new Error('fixture setup timed out');
      },
      wrapNamedFixtureCleanup: (cleanup) => async () => {
        await Promise.race([
          cleanup(),
          new Promise((_, reject) => {
            setTimeout(
              () => reject(new Error('fixture cleanup timed out')),
              10,
            );
          }),
        ]);
      },
    });

    await expect(
      resolver.resolveTestFixtures(({ value }: any) => value),
    ).rejects.toThrow('fixture setup timed out');
    expect(cleanups).toHaveLength(1);
    await expect(cleanups[0]!()).resolves.toBeUndefined();
  });

  it('reuses cleanup execution started by a timed-out setup', async () => {
    const setupError = new Error('fixture setup timed out');
    let finishCleanup: (() => void) | undefined;
    let cleanupWrapperCalls = 0;
    const fixtures = normalizeNamedFixture(
      'value',
      (_context: object, { onCleanup }: any) => {
        onCleanup(
          () =>
            new Promise<void>((resolve) => {
              finishCleanup = resolve;
            }),
        );
        return new Promise<never>(() => {});
      },
    );
    const cleanups: (() => Promise<void>)[] = [];
    const resolver = createFixtureResolver(fixtures, {}, cleanups, {
      runNamedFixtureSetup: async (setup, onTimeout) => {
        void setup();
        await Promise.resolve();
        onTimeout();
        throw setupError;
      },
      wrapNamedFixtureCleanup: (cleanup) => async () => {
        cleanupWrapperCalls++;
        await cleanup();
      },
    });

    await expect(
      resolver.resolveTestFixtures(({ value }: any) => value),
    ).rejects.toBe(setupError);
    expect(cleanupWrapperCalls).toBe(1);

    const queuedCleanup = cleanups[0]!();
    expect(cleanupWrapperCalls).toBe(1);
    finishCleanup?.();
    await expect(queuedCleanup).resolves.toBeUndefined();
  });

  it('does not parse callbacks when the test has no fixtures', async () => {
    await expect(
      emptyFixtureResolver.resolveTestFixtures((context: unknown) => context),
    ).resolves.toBeUndefined();
  });

  it('allows named hook contexts without inferring fixture dependencies', async () => {
    let setupAttempts = 0;
    const context = { task: { name: 'test' } };
    const fixtures = normalizeFixtures({
      page: [
        async (_context: any, use: any) => {
          setupAttempts++;
          await use('page');
        },
      ],
    } as any);
    const resolver = createResolver(fixtures, context);

    await resolver.resolveHookFixtures((hookContext) => {
      const { page } = hookContext;
      for (const hookContext of [{ page: 'local' }]) {
        expect(hookContext.page).toBe('local');
      }
      return [hookContext.task.name, page];
    }, context);

    expect(setupAttempts).toBe(0);
    expect(context).toEqual({ task: { name: 'test' } });
  });

  it('allows TestContext properties in destructured hooks', async () => {
    const context = Object.assign(() => {}, { task: { name: 'test' } });

    await expect(
      emptyFixtureResolver.resolveHookFixtures(
        ({ task }) => task.name,
        context,
      ),
    ).resolves.toEqual({ status: 'resolved' });
  });

  it('does not treat Function properties as TestContext properties', async () => {
    const context = Object.assign(() => {}, { task: { name: 'test' } });

    await expect(
      emptyFixtureResolver.resolveHookFixtures(({ name }) => name, context),
    ).rejects.toThrow('Hook has unknown fixture "name"');
  });

  it('rejects hook fixtures missing from the current test', async () => {
    const context = { task: { name: 'plain test' } };

    await expect(
      emptyFixtureResolver.resolveHookFixtures(({ custom }) => custom, context),
    ).rejects.toThrow(
      'Hook has unknown fixture "custom". Every test in the hook\'s suite must provide it.',
    );
  });

  it('validates all hook fixtures before starting requested fixture setup', async () => {
    let setupAttempts = 0;
    const fixtures = normalizeFixtures({
      available: [
        async (_context: any, use: any) => {
          setupAttempts++;
          await use('available');
        },
      ],
    } as any);
    const context = {
      task: { name: 'test' },
    };
    const resolver = createResolver(fixtures, context);

    await expect(
      resolver.resolveHookFixtures(
        ({ available, missing }) => available ?? missing,
        context,
      ),
    ).rejects.toThrow('Hook has unknown fixture "missing"');
    expect(setupAttempts).toBe(0);
  });

  it('resolves fixtures directly destructured by hooks', async () => {
    const context: Record<string, any> = {};
    const fixtures = normalizeFixtures({ fixture: 'fixture' } as any);
    const resolver = createResolver(fixtures, context);

    await resolver.resolveHookFixtures(({ fixture }) => fixture, context);

    expect(context.fixture).toBe('fixture');
  });

  it('rejects rest properties in destructured hook parameters', async () => {
    const fixtures = normalizeFixtures({ fixture: 'fixture' } as any);
    const context = {};
    const resolver = createResolver(fixtures, context);

    await expect(
      resolver.resolveHookFixtures(
        ({ fixture, ...rest }) => [fixture, rest],
        context,
      ),
    ).rejects.toThrow(/Rest property/);
  });

  it('rejects defaults instead of partially resolving fixture names', async () => {
    const fixtures = normalizeFixtures({
      title: 'title',
      page: 'page',
    } as any);
    const context = {};
    const resolver = createResolver(fixtures, context);

    const propertyDefault = Object.assign(() => {}, {
      toString: () => '({ title = "🔒", page }) => page',
    });
    await expect(
      resolver.resolveHookFixtures(propertyDefault, context),
    ).rejects.toThrow(/Default values are not supported/);

    const contextDefault = Object.assign(() => {}, {
      toString: () => '({ page } = {}) => page',
    });
    await expect(
      resolver.resolveHookFixtures(contextDefault, context),
    ).rejects.toThrow(/Default values are not supported/);
  });

  it('caches parsed fixture props across test attempts', async () => {
    let parseCalls = 0;
    const context: Record<string, any> = {};
    const fixtures = normalizeFixtures({ fixture: 'fixture' } as any);
    const resolver = createResolver(fixtures, context);
    const hook = Object.assign(() => {}, {
      toString: () => {
        parseCalls++;
        return '({ fixture }) => fixture';
      },
    });

    await resolver.resolveHookFixtures(hook, context);
    await resolver.resolveHookFixtures(hook, context);

    expect(parseCalls).toBe(1);
  });

  it('activates auto and requested test fixtures', async () => {
    const order: string[] = [];
    const fixtures = normalizeFixtures({
      autoFix: [
        async (_ctx: any, use: any) => {
          order.push('auto');
          await use('A');
        },
        { auto: true },
      ],
      usedFix: [
        async (_ctx: any, use: any) => {
          order.push('used');
          await use('U');
        },
      ],
      unusedFix: [
        async (_ctx: any, use: any) => {
          order.push('unused');
          await use('X');
        },
      ],
    } as any);

    const context: Record<string, any> = {};
    const cleanups: (() => Promise<void>)[] = [];
    const resolver = createResolver(fixtures, context, cleanups);

    await resolver.resolveTestFixtures(({ usedFix }: any) => usedFix);

    expect(context.autoFix).toBe('A');
    expect(context.usedFix).toBe('U');
    expect('unusedFix' in context).toBe(false);
    expect(order).toEqual(['auto', 'used']);
    expect(cleanups).toHaveLength(2);
  });

  it('shares fixture instances across hook and test callbacks', async () => {
    const setups: string[] = [];
    const fixtures = normalizeFixtures({
      shared: [
        async (_ctx: any, use: any) => {
          setups.push('shared');
          await use('value');
        },
      ],
    } as any);
    const context: Record<string, any> = {};
    const resolver = createResolver(fixtures, context);

    await resolver.resolveTestFixtures(({ shared }: any) => shared);
    await resolver.resolveHookFixtures(({ shared }) => shared, context);

    expect(context.shared).toBe('value');
    expect(setups).toEqual(['shared']);
  });

  it('shares pending fixture setup between parallel hooks', async () => {
    const events: string[] = [];
    const fixtures = normalizeFixtures({
      shared: async (
        _context: unknown,
        use: (value: string) => Promise<void>,
      ) => {
        events.push('setup');
        await Promise.resolve();
        await use('shared');
        events.push('cleanup');
      },
    });
    const context: Record<string, unknown> = {};
    const cleanups: (() => Promise<void>)[] = [];
    const resolver = createResolver(fixtures, context, cleanups);
    const hook = ({ shared }: { shared: string }) => shared;

    await Promise.all([
      resolver.resolveHookFixtures(hook, context),
      resolver.resolveHookFixtures(hook, context),
    ]);
    expect(context.shared).toBe('shared');
    expect(events).toEqual(['setup']);
    expect(cleanups).toHaveLength(1);
    await cleanups[0]!();
    expect(events).toEqual(['setup', 'cleanup']);
  });

  it('throws on circular fixture dependencies', async () => {
    const fixtures = normalizeFixtures({
      x: [async ({ y }: any, use: any) => use(y)],
      y: [async ({ x }: any, use: any) => use(x)],
    } as any);

    const resolver = createResolver(fixtures);

    await expect(
      resolver.resolveTestFixtures(({ x }: any) => x),
    ).rejects.toThrow(/Circular fixture dependency/);
  });

  it('rejects cycles spanning simultaneous fixture dependency walks', async () => {
    const fixtures = normalizeFixtures({
      slow: async (
        _context: unknown,
        use: (value: string) => Promise<void>,
      ) => {
        await Promise.resolve();
        await use('slow');
      },
      x: async (
        { slow, y }: { slow: string; y: string },
        use: (value: string) => Promise<void>,
      ) => use(slow + y),
      y: async ({ x }: { x: string }, use: (value: string) => Promise<void>) =>
        use(x),
    });
    const context = {};
    const resolver = createResolver(fixtures, context);
    const resolutions = await Promise.allSettled([
      resolver.resolveHookFixtures(({ x }: { x: string }) => x, context),
      resolver.resolveHookFixtures(({ y }: { y: string }) => y, context),
    ]);
    expect(resolutions).toEqual([
      {
        status: 'rejected',
        reason: expect.objectContaining({
          message: 'Circular fixture dependency: x',
        }),
      },
      {
        status: 'rejected',
        reason: expect.objectContaining({
          message: 'Circular fixture dependency: y',
        }),
      },
    ]);
  });

  it('does not retry fixtures after setup failures', async () => {
    let setupAttempts = 0;
    const fixtures = normalizeFixtures({
      failing: [
        async () => {
          setupAttempts++;
          throw new Error('fixture setup failed');
        },
      ],
    } as any);
    const context = {};
    const resolver = createResolver(fixtures, context);

    await expect(
      resolver.resolveTestFixtures(({ failing }: any) => failing),
    ).rejects.toThrow('fixture setup failed');
    await expect(
      resolver.resolveHookFixtures(({ failing }) => failing, context),
    ).resolves.toEqual({ status: 'skipped' });

    expect(setupAttempts).toBe(1);
  });

  it('tears down fixture setup that finishes after cancellation', async () => {
    const events: string[] = [];
    let cleanupWrapperCalls = 0;
    let continueSetup: (() => void) | undefined;
    let continueTeardown: (() => void) | undefined;
    const setupPaused = new Promise<void>((resolve) => {
      continueSetup = resolve;
    });
    const teardownPaused = new Promise<void>((resolve) => {
      continueTeardown = resolve;
    });
    let teardownStarted: (() => void) | undefined;
    const teardownStartedPromise = new Promise<void>((resolve) => {
      teardownStarted = resolve;
    });
    const fixtures = normalizeFixtures({
      slow: [
        async (_context: any, use: any) => {
          await setupPaused;
          events.push('setup');
          await use('slow');
          events.push('teardown:start');
          teardownStarted!();
          await teardownPaused;
          events.push('teardown');
        },
      ],
    } as any);
    const context: Record<string, any> = {};
    const cleanups: (() => Promise<void>)[] = [];
    const resolver = createFixtureResolver(fixtures, context, cleanups, {
      wrapNamedFixtureCleanup: (cleanup) => async () => {
        cleanupWrapperCalls++;
        await cleanup();
      },
    });

    const resolution = resolver.resolveHookFixtures(
      ({ slow }) => slow,
      context,
    );
    await Promise.resolve();
    const cancellation = resolver.cancelPendingFixtures();
    continueSetup!();

    await expect(cancellation?.teardownStarted).resolves.toBeUndefined();
    await teardownStartedPromise;
    const resolutionSettled = await Promise.race([
      resolution.then(() => true),
      new Promise<false>((resolve) => {
        setImmediate(() => resolve(false));
      }),
    ]);

    expect(resolutionSettled).toBe(false);
    continueTeardown!();
    await expect(resolution).resolves.toEqual({ status: 'skipped' });
    expect(cleanupWrapperCalls).toBe(1);
    expect(events).toEqual(['setup', 'teardown:start', 'teardown']);
    expect(context).toEqual({});
    expect(cleanups).toEqual([]);
  });

  it('settles named fixture cancellation after cleanup finishes', async () => {
    const events: string[] = [];
    let setupStarted: (() => void) | undefined;
    const setupStartedPromise = new Promise<void>((resolve) => {
      setupStarted = resolve;
    });
    const fixtures = normalizeNamedFixture(
      'slow',
      async (_context: any, { onCleanup }: any) => {
        onCleanup(() => {
          events.push('cleanup');
        });
        setupStarted!();
        await new Promise<never>(() => {});
      },
    );
    const context = {};
    const resolver = createResolver(fixtures, context);

    const resolution = resolver.resolveHookFixtures(
      ({ slow }) => slow,
      context,
    );
    await setupStartedPromise;
    const cancellation = resolver.cancelPendingFixtures();

    await expect(cancellation?.teardownStarted).resolves.toBeUndefined();
    const result = await Promise.race([
      resolution,
      new Promise<'pending'>((resolve) => {
        setTimeout(() => resolve('pending'), 50);
      }),
    ]);

    expect(result).toEqual({ status: 'skipped' });
    expect(events).toEqual(['cleanup']);
  });

  it('settles a cancelled fixture that returns without calling use', async () => {
    let continueSetup: (() => void) | undefined;
    const setupPaused = new Promise<void>((resolve) => {
      continueSetup = resolve;
    });
    const fixtures = normalizeFixtures({
      slow: [
        async () => {
          await setupPaused;
        },
      ],
    } as any);
    const context = {};
    const resolver = createResolver(fixtures, context);

    const resolution = resolver.resolveHookFixtures(
      ({ slow }) => slow,
      context,
    );
    await Promise.resolve();
    resolver.cancelPendingFixtures();
    continueSetup!();

    const resolutionSettled = await Promise.race([
      resolution.then(() => true),
      new Promise<false>((resolve) => {
        setImmediate(() => resolve(false));
      }),
    ]);

    expect(resolutionSettled).toBe(true);
    await expect(resolution).resolves.toEqual({ status: 'skipped' });
  });

  it('registers cleanups in reverse (unshift) order', async () => {
    const cleaned: string[] = [];
    const fixtures = normalizeFixtures({
      first: [
        async (_c: any, use: any) => {
          await use(1);
          cleaned.push('first');
        },
        { auto: true },
      ],
      second: [
        async (_c: any, use: any) => {
          await use(2);
          cleaned.push('second');
        },
        { auto: true },
      ],
    } as any);

    const cleanups: (() => Promise<void>)[] = [];
    const resolver = createResolver(fixtures, {}, cleanups);

    await resolver.resolveTestFixtures();
    for (const cleanup of cleanups) {
      await cleanup();
    }
    expect(cleaned).toEqual(['second', 'first']);
  });

  it('resolves fixtures from the second parameter for test.for callbacks', async () => {
    const createFixtures = () =>
      normalizeFixtures({
        autoFix: [
          async (_c: any, use: any) => {
            await use('auto');
          },
          { auto: true },
        ],
        db: 'db-conn',
        unused: async (_c: any, use: any) => {
          await use('unused');
          throw new Error('unused fixture should not run');
        },
      } as any);

    const primitiveCtx: Record<string, any> = {};
    await createResolver(createFixtures(), primitiveCtx).resolveTestFixtures(
      (row: number, { db }: any) => [row, db],
      1,
    );
    expect(primitiveCtx).toEqual({ autoFix: 'auto', db: 'db-conn' });

    const objectCtx: Record<string, any> = {};
    await createResolver(createFixtures(), objectCtx).resolveTestFixtures(
      ({ unused }: any, { db }: any) => [unused, db],
      1,
    );
    expect(objectCtx).toEqual({ autoFix: 'auto', db: 'db-conn' });

    const complexFirstParamCtx: Record<string, any> = {};
    const complexFirstParamFn = Object.assign(() => {}, {
      toString: () =>
        `(row = getDefault("https://a.com", (1, 2)), { db }) => [row, db]`,
    });
    await createResolver(
      createFixtures(),
      complexFirstParamCtx,
    ).resolveTestFixtures(complexFirstParamFn, 1);
    expect(complexFirstParamCtx).toEqual({ autoFix: 'auto', db: 'db-conn' });

    const omittedParamCtx: Record<string, any> = {};
    await createResolver(createFixtures(), omittedParamCtx).resolveTestFixtures(
      (row: number) => row,
      1,
    );
    expect(omittedParamCtx).toEqual({ autoFix: 'auto' });

    const singleArrowCtx: Record<string, any> = {};
    const singleArrowFn = Object.assign(() => {}, {
      toString: () => 'row => expect(row, msg)',
    });
    await createResolver(createFixtures(), singleArrowCtx).resolveTestFixtures(
      singleArrowFn,
      1,
    );
    expect(singleArrowCtx).toEqual({ autoFix: 'auto' });

    const underscoreCtx: Record<string, any> = {};
    await createResolver(createFixtures(), underscoreCtx).resolveTestFixtures(
      (row: number, _ctx: any) => [row, _ctx],
      1,
    );
    expect(underscoreCtx).toEqual({ autoFix: 'auto' });

    await expect(
      createResolver(createFixtures()).resolveTestFixtures(
        (row: number, ctx: any) => [row, ctx],
        1,
      ),
    ).rejects.toThrow(
      'Second argument must use the object destructuring pattern: ctx',
    );

    await expect(
      createResolver(createFixtures()).resolveTestFixtures(
        ({ id }: any, ctx: any) => [id, ctx],
        1,
      ),
    ).rejects.toThrow(
      'Second argument must use the object destructuring pattern: ctx',
    );
  });

  it('skips callback parameter parsing when paramIndex is null while running auto fixtures', async () => {
    let parseCalls = 0;
    const fixtures = normalizeFixtures({
      autoFix: [
        async (_c: any, use: any) => {
          await use('auto');
        },
        { auto: true },
      ],
      db: 'db-conn',
    } as any);
    const context: Record<string, any> = {};
    const fn = Object.assign(() => {}, {
      toString: () => {
        parseCalls++;
        return '(row) => row';
      },
    });

    await createResolver(fixtures, context).resolveTestFixtures(fn, null);

    expect(parseCalls).toBe(0);
    expect(context).toEqual({ autoFix: 'auto' });
  });

  it('isolates parsed fixture prop cache entries by parameter index', async () => {
    let parseCalls = 0;
    const fixtures = normalizeFixtures({
      first: 'first-value',
      second: 'second-value',
    } as any);
    const sharedFn = Object.assign(() => {}, {
      toString: () => {
        parseCalls++;
        return '({ first }, { second }) => [first, second]';
      },
    });

    const firstContext: Record<string, any> = {};
    await createResolver(fixtures, firstContext).resolveTestFixtures(
      sharedFn,
      0,
    );
    expect(firstContext).toEqual({ first: 'first-value' });

    const secondContext: Record<string, any> = {};
    await createResolver(fixtures, secondContext).resolveTestFixtures(
      sharedFn,
      1,
    );
    expect(secondContext).toEqual({ second: 'second-value' });

    await createResolver(fixtures, {}).resolveTestFixtures(sharedFn, 0);
    await createResolver(fixtures, {}).resolveTestFixtures(sharedFn, 1);
    expect(parseCalls).toBe(2);
  });

  it('supports legacy @rstest/playwright@1.0.0 test.for wrappers without misclassifying 1-arg user callbacks', async () => {
    const createFixtures = () =>
      normalizeFixtures({
        id: async (_c: any, use: any) => {
          await use('fixture-id');
          throw new Error('row property should not trigger fixture setup');
        },
        page: 'playwright-page',
      } as any);

    const legacyWrapper = Object.defineProperty(
      (_param: unknown, _context: unknown) => {},
      'toString',
      {
        configurable: true,
        value: () => '({ page }) => {}',
      },
    );
    const legacyCtx: Record<string, any> = {};
    await createResolver(createFixtures(), legacyCtx).resolveTestFixtures(
      legacyWrapper,
      1,
    );
    expect(legacyCtx).toEqual({ page: 'playwright-page' });

    const legacyNamedWrapper = Object.defineProperty(
      (_param: unknown, _context: unknown) => {},
      'toString',
      {
        configurable: true,
        value: () => '(_) => {}',
      },
    );
    const legacyNamedCtx: Record<string, any> = {};
    await createResolver(createFixtures(), legacyNamedCtx).resolveTestFixtures(
      legacyNamedWrapper,
      1,
    );
    expect(legacyNamedCtx).toEqual({});

    const userCtx: Record<string, any> = {};
    await createResolver(createFixtures(), userCtx).resolveTestFixtures(
      ({ id }: { id: number }) => {
        void id;
      },
      1,
    );
    expect(userCtx).toEqual({});

    const emptyBodyUserCtx: Record<string, any> = {};
    await createResolver(
      createFixtures(),
      emptyBodyUserCtx,
    ).resolveTestFixtures(({ id: _id }: { id: number }) => {}, 1);
    expect(emptyBodyUserCtx).toEqual({});
  });
});
