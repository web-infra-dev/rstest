import type { FunctionLike } from '../../types';
import { MockWeakSet } from './mockRegistry';

// Classes and built-in constructors have a read-only `prototype`, unlike plain
// functions. This also recognizes a class from another realm.
export const isClassConstructor = (fn: FunctionLike): boolean =>
  Object.getOwnPropertyDescriptor(fn, 'prototype')?.writable === false;

export type ClassBuilder = {
  build: (
    implementation: FunctionLike,
    args: unknown[],
    newTarget: FunctionLike,
  ) => object;
  restorePrototype: () => void;
};

/**
 * Builds the instances of a mock whose implementation is a class.
 *
 * The class a mock was created with sits behind `mock.prototype`, so changes to
 * that prototype reach its instances. A replacement class builds its own
 * instances instead, so a later implementation cannot change existing ones.
 */
export const createClassBuilder = ({
  mock,
  spy,
  original,
  isolatePrototype,
}: {
  mock: FunctionLike;
  /** The function whose default prototype `mock` can expose as its own. */
  spy: FunctionLike;
  original: FunctionLike | undefined;
  /** Gives instances of an auto-mocked class their own method mocks. */
  isolatePrototype?: (prototype: object) => void;
}): ClassBuilder => {
  let defaultPrototype: object | undefined;
  let originalParent: object | null | undefined;
  let instances: MockWeakSet<object> | undefined;

  // An assigned prototype can belong to a real class, which must not change.
  const getDefaultPrototype = () => {
    const { prototype } = mock;
    const owner = prototype?.constructor;
    if (owner === spy || owner === mock) defaultPrototype = prototype;
    return prototype === defaultPrototype ? defaultPrototype : undefined;
  };

  const setPrototypeParent = (parent?: object) => {
    if (!parent && originalParent === undefined) return;
    const prototype = getDefaultPrototype();
    if (!prototype) return;
    if (originalParent === undefined) {
      originalParent = Object.getPrototypeOf(prototype) as object | null;
    }
    Reflect.setPrototypeOf(prototype, parent ?? originalParent);
    if (!parent) originalParent = undefined;
  };

  // Keeps `instanceof mock` true for instances that do not inherit from it.
  const addInstance = (instance: object) => {
    if (!instances) {
      const known = new MockWeakSet<object>();
      const hasInstance = mock[Symbol.hasInstance];
      Object.defineProperty(mock, Symbol.hasInstance, {
        configurable: true,
        value(this: FunctionLike, value: object) {
          return (
            (this.prototype === mock.prototype && known.has(value)) ||
            hasInstance.call(this, value)
          );
        },
      });
      instances = known;
    }
    instances.add(instance);
  };

  const createIsolatedTarget = (
    base: FunctionLike,
    isolate: (prototype: object) => void,
  ): FunctionLike => {
    const prototype: object = Object.create(base.prototype);
    // Methods that the class does not define stay auto-mocked.
    for (const key of Reflect.ownKeys(mock.prototype)) {
      if (key in prototype) continue;
      Object.defineProperty(
        prototype,
        key,
        Object.getOwnPropertyDescriptor(mock.prototype, key)!,
      );
    }
    isolate(prototype);
    const target = function () {};
    target.prototype = prototype;
    return Object.setPrototypeOf(target, base);
  };

  return {
    build: (implementation, args, newTarget) => {
      const isOriginal = implementation === original;
      const isDirect = newTarget.prototype === mock.prototype;
      const isSubclass = !isDirect && newTarget.prototype instanceof mock;

      // `super` in a subclass reads `mock.prototype`, so it has to lead to the
      // class that builds the instance.
      setPrototypeParent(
        isSubclass && !isOriginal ? implementation.prototype : undefined,
      );

      let target = newTarget;
      if (isClassConstructor(implementation)) {
        if (isOriginal && isDirect) {
          // Built-ins such as Promise create derived objects through `constructor`.
          const prototype = getDefaultPrototype();
          if (prototype) prototype.constructor = implementation;
        } else if (!isSubclass) {
          target = implementation;
        }
      }
      if (isolatePrototype) {
        target = createIsolatedTarget(target, isolatePrototype);
      }

      const instance: object = Reflect.construct(implementation, args, target);
      if (instance instanceof implementation && !(instance instanceof mock)) {
        addInstance(instance);
      }
      return instance;
    },
    restorePrototype: () => setPrototypeParent(),
  };
};
