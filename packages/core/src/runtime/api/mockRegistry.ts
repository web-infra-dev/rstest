import type { FunctionLike, MockInstance } from '../../types';

type CleanupMethod = 'mockClear' | 'mockReset';
type TrackedMock = {
  order: number;
  mock: Pick<MockInstance, CleanupMethod>;
  ref?: WeakRef<TrackedMock>;
};

// Recording or clearing a spy on Set.prototype must not call that spy again.
const { add, delete: remove, values } = Set.prototype;
const { push, pop, sort } = Array.prototype;

// Mock bookkeeping needs the original weak collection methods even for
// collections created after a test installs a spy on the native prototype.
export class MockWeakMap<K extends object, V> extends WeakMap<K, V> {}
Object.defineProperties(MockWeakMap.prototype, {
  get: { value: WeakMap.prototype.get },
  set: { value: WeakMap.prototype.set },
  has: { value: WeakMap.prototype.has },
  delete: { value: WeakMap.prototype.delete },
});

export class MockWeakSet<K extends object> extends WeakSet<K> {}
Object.defineProperties(MockWeakSet.prototype, {
  add: { value: WeakSet.prototype.add },
  has: { value: WeakSet.prototype.has },
  delete: { value: WeakSet.prototype.delete },
});

export type RealmMockFactory = (implementation: FunctionLike) => FunctionLike;
export const vmMockFactories: MockWeakMap<
  object,
  {
    makeCallable: RealmMockFactory;
    hasPlainMetadata: (implementation: FunctionLike) => boolean;
  }
> = new MockWeakMap();

// The weak map owns the state. The set lets bulk cleanup find live keys
// without retaining a mock through its own arguments or implementation.
class MockIndex<T> extends MockWeakMap<TrackedMock, T> {
  readonly refs: Set<WeakRef<TrackedMock>> = new Set();

  constructor(
    private readonly track: (entry: TrackedMock) => WeakRef<TrackedMock>,
  ) {
    super();
  }

  collect(pending: TrackedMock[]): void {
    for (const ref of values.call(this.refs)) {
      const entry = ref.deref();
      if (entry) push.call(pending, entry);
      else remove.call(this.refs, ref);
    }
  }

  override set(entry: TrackedMock, state: T): this {
    add.call(this.refs, this.track(entry));
    return super.set(entry, state);
  }

  override delete(entry: TrackedMock): boolean {
    if (entry.ref) remove.call(this.refs, entry.ref);
    return super.delete(entry);
  }
}

export class MockRegistry<History, Config> {
  // A hook can start a nested cleanup. Each active sweep must see new entries.
  private readonly sweeps: ((entry: TrackedMock) => void)[] = [];
  private readonly collected = new FinalizationRegistry<WeakRef<TrackedMock>>(
    (ref) => {
      remove.call(this.histories.refs, ref);
      remove.call(this.configs.refs, ref);
    },
  );

  private readonly track = (mock: TrackedMock): WeakRef<TrackedMock> => {
    for (let i = 0; i < this.sweeps.length; i++) {
      this.sweeps[i]!(mock);
    }
    if (!mock.ref) {
      mock.ref = new WeakRef(mock);
      this.collected.register(mock, mock.ref);
    }
    return mock.ref;
  };

  histories: MockIndex<History> = new MockIndex(this.track);
  configs: MockIndex<Config> = new MockIndex(this.track);
  readonly restores: Set<WeakRef<() => void>> = new Set();
  // A native history array read before the first call stays live until cleanup.
  // Keep those views separate so observing a mock never schedules a hook.
  uncalledHistories?: MockWeakMap<TrackedMock, History>;

  discard(): void {
    this.uncalledHistories = undefined;
    this.histories = new MockIndex(this.track);
    this.configs = new MockIndex(this.track);
  }

  clean(method: CleanupMethod): void {
    this.uncalledHistories = undefined;
    const reset = method === 'mockReset';
    const pending: TrackedMock[] = [];
    this.histories.collect(pending);
    if (reset) this.configs.collect(pending);
    if (!pending.length) return;

    // Creation order doubles as the cursor: a mock in both indexes runs once.
    // A hook can make a later mock eligible while the sweep is in progress.
    const byOrder = (a: TrackedMock, b: TrackedMock) => b.order - a.order;
    let last = 0;
    push.call(this.sweeps, (entry: TrackedMock) => {
      // A static setter can call a mock before it receives its creation order.
      if (!entry.order || entry.order > last) push.call(pending, entry);
    });
    try {
      sort.call(pending, byOrder);
      while (pending.length) {
        const entry = pop.call(pending) as TrackedMock;
        if (entry.order <= last) continue;
        last = entry.order;
        const remaining = pending.length;
        if (this.histories.get(entry) || (reset && this.configs.get(entry))) {
          entry.mock[method]();
        }
        if (pending.length > remaining) sort.call(pending, byOrder);
      }
    } finally {
      pop.call(this.sweeps);
    }
  }
}
