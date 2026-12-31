import type { FunctionLike } from '../../types';
import { MockWeakMap, MockWeakSet } from './mockRegistry';

const { isPrototypeOf } = Object.prototype;

// `Object` ignores its argument when `new.target !== Object`, treating it as a
// subclass construction. Detect `%Object%` across realms via its intrinsic
// prototype chain (`Object -> Function.prototype -> Object.prototype -> null`).
const isObjectConstructor = (fn: unknown): boolean => {
  if (fn === Object) return true;
  if (typeof fn !== 'function') return false;
  const proto: unknown = Object.getOwnPropertyDescriptor(
    fn,
    'prototype',
  )?.value;
  if (
    typeof proto !== 'object' ||
    proto === null ||
    Object.getPrototypeOf(proto) !== null
  ) {
    return false;
  }
  const fnProto: unknown = Object.getPrototypeOf(fn);
  return fnProto !== null && Object.getPrototypeOf(fnProto) === proto;
};

const isObjectPrototype = (value: object): boolean => {
  if (value === Object.prototype) return true;
  if (Object.getPrototypeOf(value) !== null) return false;
  return isObjectConstructor(
    Object.getOwnPropertyDescriptor(value, 'constructor')?.value,
  );
};

// Checks whether `parent` defines `key` above `Object.prototype` so omitted
// methods like `toString` or `valueOf` keep their auto-mocked fallback.
const hasDefinedMember = (parent: object, key: PropertyKey): boolean => {
  let current: object | null = parent;
  while (current && !isObjectPrototype(current)) {
    if (Object.hasOwn(current, key)) return true;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return false;
};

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
  /** Checks whether `value` belongs to this mock without invoking user `Symbol.hasInstance`. */
  ownsInstance: (value: object) => boolean;
  /** Lets a subclass inherit from the mock again, for a function implementation. */
  unlinkSubclass: (newTarget: FunctionLike) => void;
};

/**
 * Builds the instances of a mock whose implementation is a class.
 *
 * The class a mock was created with sits behind `mock.prototype`, so changes to
 * that prototype reach its instances. A replacement class builds its own
 * instances instead. Neither changes `mock.prototype`, which all users share.
 */
export const createClassBuilder = ({
  mock,
  spy,
  original,
  isolatePrototype,
  ownsMockInstance,
}: {
  mock: FunctionLike;
  /** The function whose default prototype `mock` can expose as its own. */
  spy: FunctionLike;
  original: FunctionLike | undefined;
  /** Gives instances of an auto-mocked class their own method mocks. */
  isolatePrototype?: (prototype: object) => void;
  /** Checks whether a delegated mock owns the instance it returned. */
  ownsMockInstance: (fn: FunctionLike, value: object) => boolean;
}): ClassBuilder => {
  // Prototypes that put a replacement class behind a subclass of the mock.
  const replacements = new MockWeakMap<object, FunctionLike>();
  let instances: MockWeakSet<object> | undefined;

  // Methods that the class does not define stay auto-mocked.
  const createPrototype = (parent: object): object => {
    const prototype: object = Object.create(parent);
    for (const key of Reflect.ownKeys(mock.prototype)) {
      if (key === 'constructor' || hasDefinedMember(parent, key)) continue;
      Object.defineProperty(
        prototype,
        key,
        Object.getOwnPropertyDescriptor(mock.prototype, key)!,
      );
    }
    return prototype;
  };

  // Finds the prototype in a subclass that inherits directly from the mock.
  const findSubclassRoot = (newTarget: FunctionLike): object | undefined => {
    let current: object | null | undefined = newTarget.prototype;
    while (current) {
      const parent = Object.getPrototypeOf(current) as object | null;
      if (parent && (parent === mock.prototype || replacements.has(parent))) {
        return current;
      }
      current = parent;
    }
    return undefined;
  };

  const hasReplacementPrototype = (value: object): boolean => {
    let current = Object.getPrototypeOf(value) as object | null;
    while (current) {
      if (replacements.has(current)) return true;
      current = Object.getPrototypeOf(current) as object | null;
    }
    return false;
  };

  // Keeps `instanceof mock` true for instances that no longer inherit from `mock.prototype`.
  const ensureHasInstance = () => {
    if (instances) return instances;
    const known = new MockWeakSet<object>();
    const hasInstance = mock[Symbol.hasInstance];
    Reflect.defineProperty(mock, Symbol.hasInstance, {
      configurable: true,
      value(this: FunctionLike, value: unknown) {
        if (
          this.prototype === mock.prototype &&
          ((typeof value === 'object' && value !== null) ||
            typeof value === 'function') &&
          (known.has(value) || hasReplacementPrototype(value))
        ) {
          return true;
        }
        return hasInstance.call(this, value);
      },
    });
    instances = known;
    return known;
  };

  // `super` reads the parent of the subclass prototype, so a replacement class
  // has to be linked there.
  const linkSubclass = (root: object, implementation?: FunctionLike) => {
    const linked = replacements.get(Object.getPrototypeOf(root));
    if (linked === implementation) return;
    let parent = mock.prototype;
    if (implementation) {
      parent = createPrototype(implementation.prototype);
      replacements.set(parent, implementation);
      // Detaching `root` from `mock.prototype` drops earlier subclass instances
      // from its chain; keep them matched via `replacements`.
      ensureHasInstance();
    }
    Reflect.setPrototypeOf(root, parent);
  };

  const ownsInstance = (value: object): boolean =>
    isPrototypeOf.call(mock.prototype, value) ||
    (instances !== undefined &&
      (instances.has(value) || hasReplacementPrototype(value)));

  return {
    build: (implementation, args, newTarget) => {
      const isOriginal = implementation === original;
      const isDirect = newTarget.prototype === mock.prototype;
      const root = isDirect ? undefined : findSubclassRoot(newTarget);

      let target = newTarget;
      if (root) {
        linkSubclass(root, isOriginal ? undefined : implementation);
      } else if (
        isDirect &&
        isOriginal &&
        !isObjectConstructor(implementation)
      ) {
        // Built-ins such as Promise create derived objects through `constructor`.
        // An assigned prototype can belong to a real class, so leave it alone.
        const owner = mock.prototype.constructor;
        if (owner === spy || owner === mock) {
          mock.prototype.constructor = implementation;
        }
      } else {
        target = implementation;
      }
      if (isolatePrototype) {
        const base = target;
        target = function () {};
        target.prototype = createPrototype(base.prototype);
        isolatePrototype(target.prototype);
        Object.setPrototypeOf(target, base);
      }

      const instance: object = Reflect.construct(implementation, args, target);
      // `instanceof` could run a `Symbol.hasInstance` hook of the user's class.
      // A constructor can also return an unrelated object, which is not tracked.
      if (
        !isPrototypeOf.call(mock.prototype, instance) &&
        (isClassConstructor(implementation)
          ? isPrototypeOf.call(target.prototype, instance)
          : ownsMockInstance(implementation, instance))
      ) {
        ensureHasInstance().add(instance);
      }
      return instance;
    },
    ownsInstance,
    unlinkSubclass: (newTarget) => {
      const root = findSubclassRoot(newTarget);
      if (root) linkSubclass(root);
    },
  };
};
