import {
  addCustomEqualityTesters,
  GLOBAL_EXPECT,
  JEST_MATCHERS_OBJECT,
} from '@vitest/expect';
import { addSerializer, getSerializers } from '@vitest/snapshot';
import { beginSetupExpect } from '../../../src/runtime/worker/setupExpect';
import { isolateSnapshotSerializers } from '../../../src/runtime/api/snapshot';

it('refreshes repeated setup registrations and preserves one-time extensions', () => {
  const original = Reflect.get(globalThis, GLOBAL_EXPECT);
  const api = {
    addEqualityTesters: addCustomEqualityTesters,
    addSnapshotSerializer: addSerializer,
  };
  const testers = Reflect.get(
    globalThis,
    JEST_MATCHERS_OBJECT,
  ).customEqualityTesters;
  const initial = testers.slice();
  const restore = isolateSnapshotSerializers();
  Reflect.set(globalThis, GLOBAL_EXPECT, api);
  try {
    const once = () => undefined;
    const register = (tester: () => undefined) =>
      api.addEqualityTesters([tester]);
    const shared = { test: () => false, serialize: () => '' };
    const outside = () => undefined;
    for (let run = 0; run < 3; run++) {
      const finish = beginSetupExpect([]);
      if (run === 0) register(once);
      const fresh = [() => undefined, () => undefined];
      for (const tester of fresh) register(tester);
      api.addSnapshotSerializer(shared);
      finish();
      if (run === 0) api.addEqualityTesters([outside]);
      expect(testers).toContain(once);
      expect(testers).toContain(outside);
      expect(testers).toHaveLength(initial.length + 4);
      expect(testers).toContain(fresh[0]);
      expect(testers).toContain(fresh[1]);
      expect(
        getSerializers().filter((plugin) => plugin === shared),
      ).toHaveLength(1);
    }
  } finally {
    Reflect.set(globalThis, GLOBAL_EXPECT, original);
    testers.splice(0, testers.length, ...initial);
    restore();
  }
});
