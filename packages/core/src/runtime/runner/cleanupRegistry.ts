import type { MaybePromise } from '../../types';

type CleanupFn = () => MaybePromise<void>;

export type RegisterCleanup = (cleanup: CleanupFn) => () => boolean;
export type TakeCleanups = () => CleanupFn[];

type CleanupRegistry = {
  register: RegisterCleanup;
  take: TakeCleanups;
  has: () => boolean;
};

export const createCleanupRegistry = (symbol: symbol): CleanupRegistry => {
  const getRegistry = (): Set<CleanupFn> => {
    const globalObject = globalThis as unknown as Record<PropertyKey, unknown>;
    let registry = globalObject[symbol] as Set<CleanupFn> | undefined;

    if (!registry) {
      registry = new Set<CleanupFn>();
      globalObject[symbol] = registry;
    }

    return registry;
  };

  return {
    register(cleanup: CleanupFn): () => boolean {
      const registry = getRegistry();
      registry.add(cleanup);
      return () => registry.delete(cleanup);
    },
    has: () => getRegistry().size > 0,
    take(): CleanupFn[] {
      const registry = getRegistry();
      const cleanups = [...registry];
      registry.clear();
      return cleanups;
    },
  };
};
