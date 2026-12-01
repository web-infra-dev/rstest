import type { Mock } from '../../types';

type Key = string | symbol;

// Only invoke lazy getters installed by mockObject when constructing an instance.
export type AutomockMethods = Map<Key, PropertyDescriptor['get']>;

export type CreateMockInstanceFn = (options?: {
  prototypeMembers?: Key[];
  automockMethods?: AutomockMethods;
  name?: Key;
  originalImplementation?: (...args: any[]) => any;
  keepMembersImplementation?: boolean;
}) => Mock;

interface MockObjectOptions {
  globalConstructors: GlobalConstructors;
  createMockInstance: CreateMockInstanceFn;
  /**
   * 'automock' - Replace functions with empty mocks
   * 'autospy' - Wrap functions to track calls while keeping original behavior
   */
  type: 'automock' | 'autospy';
}

interface GlobalConstructors {
  Object: typeof Object;
  Function: typeof Function;
  Array: typeof Array;
  Map: typeof Map;
  RegExp: typeof RegExp;
}

interface PropertySnapshot {
  props: Key[];
  descriptors: Map<Key, PropertyDescriptor>;
  isModule: boolean;
}

/**
 * Get the type name of a value using Object.prototype.toString
 */
function getTypeName(value: unknown): string {
  return Object.prototype.toString.call(value).slice(8, -1);
}

/**
 * Check if value is a plain object (not a special built-in object)
 */
function isPlainObject(value: unknown): value is Record<Key, any> {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const type = getTypeName(value);
  return type === 'Object' || type === 'Module';
}

/**
 * Check if value is a function
 */
function isFunction(value: unknown): value is (...args: any[]) => any {
  return typeof value === 'function';
}

function isModuleObject(value: Record<Key, any>): boolean {
  return getTypeName(value) === 'Module' || value.__esModule;
}

/**
 * Check if a property is a built-in readonly property (e.g., function's name, length)
 */
function isBuiltinReadonly(target: unknown, prop: Key): boolean {
  const builtinFunctionProps = [
    'arguments',
    'callee',
    'caller',
    'length',
    'name',
  ];
  const builtinRegExpProps = ['source', 'global', 'flags'];

  const type = getTypeName(target);

  if (builtinFunctionProps.includes(prop as string)) {
    return type === 'Function' || type === 'AsyncFunction';
  }

  if (builtinRegExpProps.includes(prop as string)) {
    return type === 'RegExp';
  }

  return false;
}

/**
 * Collect all method names from an object's prototype chain
 */
function collectPrototypeMethods(
  proto: any,
  constructors: GlobalConstructors,
): Key[] {
  const methods: Key[] = [];
  let current = proto;

  while (
    current &&
    current !== constructors.Object.prototype &&
    current !== Object.prototype
  ) {
    for (const key of [
      ...Object.getOwnPropertyNames(current),
      ...Object.getOwnPropertySymbols(current),
    ]) {
      if (key === 'constructor') continue;

      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (descriptor?.value && typeof descriptor.value === 'function') {
        methods.push(key);
      }
    }
    current = Object.getPrototypeOf(current);
  }

  return methods;
}

/**
 * Get all enumerable properties of an object (including prototype chain, excluding built-in prototypes)
 */
function getEnumerableProperties(
  obj: any,
  constructors: GlobalConstructors,
): Key[] {
  const props = new Set<Key>();
  const isModule = getTypeName(obj) === 'Module' || obj.__esModule;

  // Modules only collect own properties
  if (isModule) {
    for (const k of Object.getOwnPropertyNames(obj)) {
      props.add(k);
    }
    for (const k of Object.getOwnPropertySymbols(obj)) {
      props.add(k);
    }
    return [...props];
  }

  // Regular objects collect properties from prototype chain until reaching built-in prototypes
  const builtinPrototypes = [
    constructors.Object.prototype,
    constructors.Function.prototype,
    constructors.Array.prototype,
    constructors.Map.prototype,
    constructors.RegExp.prototype,
    Object.prototype,
    Function.prototype,
    Array.prototype,
    Map.prototype,
    RegExp.prototype,
  ];

  let current = obj;
  while (current && !builtinPrototypes.includes(current)) {
    for (const key of [
      ...Object.getOwnPropertyNames(current),
      ...Object.getOwnPropertySymbols(current),
    ]) {
      if (key !== 'constructor') {
        props.add(key);
      }
    }
    current = Object.getPrototypeOf(current);
  }

  return [...props];
}

function getPropertyDescriptor(
  obj: any,
  prop: Key,
): PropertyDescriptor | undefined {
  let current = obj;
  const visited = new WeakSet();

  while (current) {
    if (visited.has(current)) {
      return undefined;
    }
    visited.add(current);

    const descriptor = Object.getOwnPropertyDescriptor(current, prop);
    if (descriptor) {
      return descriptor;
    }
    current = Object.getPrototypeOf(current);
  }

  return undefined;
}

/**
 * Deeply mock an object
 *
 * Core algorithm:
 * 1. Iterate over all properties of the object
 * 2. Functions → replace with mock functions (automock) or wrap as spy (autospy)
 * 3. Plain objects → process properties lazily
 * 4. Arrays → empty in automock mode, process elements recursively in autospy mode
 * 5. Primitive values → keep unchanged
 * 6. Use WeakMap to track processed objects and avoid circular references
 */
export function mockObject<T extends Record<Key, any>>(
  options: MockObjectOptions,
  object: T,
  mockExports: Record<Key, any> = {},
): T {
  const { createMockInstance, globalConstructors, type } = options;
  const isSpyMode = type === 'autospy';

  // Track processed object references to prevent infinite recursion from circular references
  const processedRefs = new WeakMap();
  const snapshotRefs = new WeakMap();

  const snapshotProperties = (value: any): PropertySnapshot | undefined => {
    if (
      !isSpyMode ||
      value === null ||
      value === undefined ||
      (typeof value !== 'object' && typeof value !== 'function') ||
      (!isPlainObject(value) && !isFunction(value))
    ) {
      return undefined;
    }

    if (snapshotRefs.has(value)) {
      return snapshotRefs.get(value);
    }

    const props = getEnumerableProperties(value, globalConstructors);
    const descriptors = new Map<Key, PropertyDescriptor>();
    const snapshot: PropertySnapshot = {
      props,
      descriptors,
      isModule: !isFunction(value) && isModuleObject(value),
    };
    snapshotRefs.set(value, snapshot);

    const isModule = snapshot.isModule;
    for (const prop of props) {
      const descriptor = isModule
        ? Object.getOwnPropertyDescriptor(value, prop)
        : getPropertyDescriptor(value, prop);
      if (descriptor) {
        descriptors.set(prop, descriptor);
      }
    }

    return snapshot;
  };

  /**
   * Create a mock instance for a function
   */
  const createFunctionMock = (
    fn: (...args: any[]) => any,
    snapshot?: PropertySnapshot,
  ): Mock => {
    const prototypeMembers = fn.prototype
      ? collectPrototypeMethods(fn.prototype, globalConstructors)
      : [];

    const automockMethods =
      !isSpyMode && prototypeMembers.length
        ? new Map<Key, PropertyDescriptor['get']>()
        : undefined;
    const mock = createMockInstance({
      automockMethods,
      name: fn.name,
      prototypeMembers,
      originalImplementation: isSpyMode ? fn : undefined,
      keepMembersImplementation: isSpyMode,
    });
    processProperties(fn, mock, snapshot);
    if (automockMethods) {
      for (const key of prototypeMembers) {
        const descriptor = Object.getOwnPropertyDescriptor(mock.prototype, key);
        if (descriptor) automockMethods.set(key, descriptor.get);
      }
    }
    return mock;
  };

  /**
   * Process a single value and return the mocked value
   */
  const processValue = (value: any, snapshot?: PropertySnapshot): any => {
    // Return primitive values as-is
    if (value === null || value === undefined) {
      return value;
    }

    if (typeof value !== 'object' && typeof value !== 'function') {
      return value;
    }

    // Already a mock function, return as-is
    if (value._isMockFunction) {
      return value;
    }

    // Check if already processed (circular reference)
    if (typeof value === 'object' && processedRefs.has(value)) {
      return processedRefs.get(value);
    }

    // Handle functions
    if (isFunction(value)) {
      return createFunctionMock(value, snapshot);
    }

    // Handle arrays
    if (Array.isArray(value)) {
      if (!isSpyMode) {
        // automock mode: return empty array
        return new globalConstructors.Array();
      }
      // autospy mode: process array elements recursively
      const result = new globalConstructors.Array(value.length);
      for (let index = 0; index < value.length; index++) {
        if (index in value) {
          result[index] = processValue(value[index]);
        }
      }
      return result;
    }

    // Handle plain objects
    if (isPlainObject(value)) {
      const result = globalConstructors.Object.create(
        globalConstructors.Object.prototype,
      ) as Record<Key, any>;
      processedRefs.set(value, result);
      processProperties(value, result, snapshot);
      return result;
    }

    // Other types (Date, RegExp, Map, etc.) return as-is
    return value;
  };

  /**
   * Process all properties of an object
   */
  const processProperties = (
    source: Record<Key, any>,
    target: Record<Key, any>,
    snapshot?: PropertySnapshot,
  ): void => {
    const props =
      snapshot?.props ?? getEnumerableProperties(source, globalConstructors);
    const isModule = snapshot?.isModule ?? isModuleObject(source);

    for (const prop of props) {
      // Skip built-in readonly properties
      if (isBuiltinReadonly(source, prop)) {
        continue;
      }

      const descriptor =
        snapshot?.descriptors.get(prop) ?? getPropertyDescriptor(source, prop);
      if (!descriptor) continue;

      // Handle getter/setter (non-module)
      if (!isModule && descriptor.get) {
        try {
          if (isSpyMode) {
            Object.defineProperty(target, prop, descriptor);
          } else {
            // automock mode: getter returns undefined
            Object.defineProperty(target, prop, {
              configurable: descriptor.configurable,
              enumerable: descriptor.enumerable,
              get: () => undefined,
              set: descriptor.set ? () => undefined : undefined,
            });
          }
        } catch {
          // Ignore definition failures
        }
        continue;
      }

      const hasValue = 'value' in descriptor;
      const value = hasValue ? descriptor.value : undefined;
      const sourceValue =
        hasValue && isSpyMode && Array.isArray(value) ? value.slice() : value;
      const sourceSnapshot = hasValue ? snapshotProperties(value) : undefined;
      const recursiveFunctionMock =
        hasValue && isFunction(source) && value === source ? target : undefined;
      const canInstallLazyProperty = !(
        isFunction(target) &&
        prop === 'prototype' &&
        value &&
        typeof value === 'object'
      );

      if (!canInstallLazyProperty) {
        try {
          target[prop] =
            recursiveFunctionMock ?? processValue(sourceValue, sourceSnapshot);
        } catch {
          // Ignore assignment failures (some properties may be readonly)
        }
        continue;
      }

      try {
        let initialized = false;
        let mockedValue: any;
        const getSourceValue = () => (hasValue ? sourceValue : source[prop]);

        Object.defineProperty(target, prop, {
          configurable: descriptor.configurable,
          enumerable: descriptor.enumerable,
          get: () => {
            if (!initialized) {
              initialized = true;
              try {
                mockedValue =
                  recursiveFunctionMock ??
                  processValue(getSourceValue(), sourceSnapshot);
              } catch {
                mockedValue = undefined;
              }
            }
            return mockedValue;
          },
          set: (newValue) => {
            initialized = true;
            mockedValue = newValue;
          },
        });
      } catch {
        // Ignore definition failures
      }
    }
  };

  // Start processing
  processedRefs.set(object, mockExports);
  processProperties(object, mockExports);

  return mockExports as T;
}
