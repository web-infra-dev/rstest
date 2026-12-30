import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { expect, it } from '@rstest/core';

const key = Symbol.for('rstest.previousVmGlobal');
const previous: WeakRef<object> | undefined = Reflect.get(process, key);
if (previous) {
  Reflect.deleteProperty(process, key);
  it('collects the previous VM global', async () => {
    const gc: () => void = runInNewContext('gc');
    for (let i = 0; i < 5; i++) {
      await setImmediate();
      gc();
    }
    expect(previous.deref()).toBeUndefined();
  });
} else {
  // A WeakRef created in this VM would retain the realm through its prototype.
  const Ref: WeakRefConstructor = runInNewContext('WeakRef');
  Reflect.set(process, key, new Ref(globalThis));
}
