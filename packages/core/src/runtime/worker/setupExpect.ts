import util from 'node:util';
import { JEST_MATCHERS_OBJECT, type Tester } from '@vitest/expect';
import { getSerializers } from '@vitest/snapshot';
import type { EntryInfo } from '../../types/worker';
import { getGlobalExpect } from '../api/expect';

let setupRun: { id: symbol; entries: EntryInfo[] } | undefined;
let installed = false;

// Setup can mix fresh closures with imports that only register once. Only
// replace a group when its registration site runs again in a later setup.
function trackRegistrations<T, A>(
  register: (arg: A) => void,
  registry: () => T[],
  entries: (arg: A) => T[],
): (arg: A) => void {
  const groups = new Map<string, { run: symbol; values: T[] }>();

  return function registerExtension(this: unknown, arg) {
    if (!setupRun) return register.call(this, arg);

    // A cached import and a rerun setup can call the same helper. Include its
    // callers up to the module boundary, before the project-specific runtime.
    const frames: string[] = [];
    if (util.getCallSites) {
      const { entries: setupEntries } = setupRun;
      for (const { scriptName, lineNumber, columnNumber } of util
        .getCallSites()
        .slice(1)) {
        if (
          setupEntries.some((entry) => entry.runtimeDistPath === scriptName)
        ) {
          break;
        }
        // The same setup file can be emitted under several project paths.
        const entry = setupEntries.find(
          (entry) => entry.distPath === scriptName,
        );
        frames.push(
          `${entry?.testPath ?? scriptName}:${lineNumber}:${columnNumber}`,
        );
      }
    } else {
      // Node 20's formatted stack maps the runtime path to rspack/bootstrap.
      const error = new Error();
      Error.captureStackTrace(error, registerExtension);
      if (typeof error.stack === 'string') {
        for (const frame of error.stack.split('\n').slice(1)) {
          if (frame.includes('__rspack_require')) break;
          frames.push(frame);
        }
      }
    }
    const site = frames.join('\n');
    if (!site) return register.call(this, arg);

    let group = groups.get(site);
    if (group?.run !== setupRun.id) {
      if (group) {
        const current = registry();
        for (const value of group.values) {
          const index = current.indexOf(value);
          if (index !== -1) current.splice(index, 1);
        }
      }
      group = { run: setupRun.id, values: [] };
      groups.set(site, group);
    }
    const result = register.call(this, arg);
    group.values.push(...entries(arg));
    return result;
  };
}

export const beginSetupExpect = (entries: EntryInfo[]): (() => void) => {
  if (!installed) {
    const expect = getGlobalExpect();
    // Helpers can capture these methods once and call them on every setup.
    expect.addEqualityTesters = trackRegistrations(
      expect.addEqualityTesters,
      () => Reflect.get(globalThis, JEST_MATCHERS_OBJECT).customEqualityTesters,
      (testers: Tester[]) => testers,
    );
    expect.addSnapshotSerializer = trackRegistrations(
      expect.addSnapshotSerializer,
      getSerializers,
      (serializer) => [serializer],
    );
    installed = true;
  }
  setupRun = { id: Symbol(), entries };
  return () => {
    setupRun = undefined;
  };
};
