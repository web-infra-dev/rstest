import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { threadId } from 'node:worker_threads';
import { beforeAll, expect, it } from '@rstest/core';
import { registerExtensions } from './check';
import { registerProbe } from './registerProbe';

// The native process survives VM files; this also makes the checks independent
// of file and project scheduling order.
const key = Symbol.for('rstest.e2e.expectExtension.fileCount');
const fileCount = (Reflect.get(process, key) ?? 0) + 1;
Reflect.set(process, key, fileCount);
console.log(`EXPECT_EXTENSION_WORKER:${process.pid}:${threadId}`);

const checkSetup = (value: unknown) => {
  if (value === 'setup probe' && fileCount !== Reflect.get(process, key)) {
    throw new Error('A previous setup registration is still active');
  }
};
const tester = (value: unknown) => {
  checkSetup(value);
  return undefined;
};
const serializer = {
  test(value: unknown) {
    checkSetup(value);
    return false;
  },
  serialize: () => '',
};
expect.addEqualityTesters([tester]);
expect.addSnapshotSerializer(serializer);
registerProbe('repeated');

const shared = process.env.EXPECT_EXTENSION_SHARED === 'true' && fileCount > 1;
beforeAll(() => {
  expect('cached').toEqual('matched');
  expect('cached').toMatchInlineSnapshot('cached');
  expect('repeated').toEqual('matched');
  expect('repeated').toMatchInlineSnapshot('repeated');
  expect('setup probe').toEqual('setup probe');
  expect('setup probe').toMatchInlineSnapshot('"setup probe"');
  const first = { equalGroup: true, value: 1 };
  const second = { equalGroup: true, value: 2 };
  if (shared) {
    expect(first).toEqual(second);
    expect('override').toBe('different');
  } else {
    expect(first).not.toEqual(second);
    expect(() => expect('override').toBe('different')).toThrow();
    expect(() => expect('file').toFileValue()).toThrow('Invalid Chai property');
    expect(() => expect('context').toContextValue()).toThrow(
      'Invalid Chai property',
    );
  }
  expect(Object.hasOwn(expect, 'toFileValue')).toEqual(shared);
  expect(Object.hasOwn(expect.not, 'toFileValue')).toEqual(shared);
  expect(Object.hasOwn(expect.not, 'toContextValue')).toEqual(shared);
  expect('value').toMatchInlineSnapshot(shared ? 'latest' : '"value"');
});

const toSetupValue = (value: unknown) => ({
  pass: value === 'setup',
  message: () => 'expected setup',
});
expect.extend({ toSetupValue });

if (process.env.EXPECT_EXTENSION_GC === 'true') {
  const matcherKey = Symbol.for('rstest.e2e.expectExtension.matcher');
  if (fileCount === 1) {
    const refs: WeakRef<object>[] = [
      new WeakRef(tester),
      new WeakRef(serializer),
    ];
    if (process.env.EXPECT_EXTENSION_SHARED !== 'true') {
      refs.push(new WeakRef(toSetupValue));
    }
    Reflect.set(process, matcherKey, refs);
  } else {
    const previous: WeakRef<object>[] = Reflect.get(process, matcherKey);
    it('collects the previous setup extensions', async () => {
      const gc: () => void = runInNewContext('gc');
      for (let i = 0; i < 3; i++) {
        await setImmediate();
        gc();
      }
      for (const ref of previous) expect(ref.deref()).toBeUndefined();
    });
  }
}

expect.addSnapshotSerializer({
  test: (value) => value === 'setup',
  serialize: () => 'from setup',
});

if (fileCount === 1 && process.env.EXPECT_EXTENSION_FAILURE === 'setup') {
  registerExtensions();
  expect.addSnapshotSerializer({
    test: (value) => value === 'value',
    serialize: () => 'leaked from failed setup',
  });
  throw new Error('EXPECT_EXTENSION_EXPECTED_SETUP_FAILURE');
}
