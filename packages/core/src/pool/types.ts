import type {
  KnownCoverageStructure,
  RuntimeRPC,
  RunWorkerOptions,
} from '../types';
import type { RstestPoolType } from '../types/config';
import type { TestEnvironmentModuleFallback } from './protocol';
import type { RssTrace } from '../utils/traceRss';

export type PoolWorkerKind = RstestPoolType;

export type PoolTask = {
  worker: PoolWorkerKind;
  type: 'run' | 'collect';
  /** Host-only identity for tasks that can share a worker. */
  reuseKey: string;
  options: RunWorkerOptions['options'];
  rpcMethods: RuntimeRPC;
  /** Host-only callback evaluated after slot acquisition, just before sending. */
  getKnownCoverageStructures?: () => KnownCoverageStructure[] | undefined;
  onRetry?: (attempt: number, ceiling: number) => void;
  loadAssets?: () => Promise<
    NonNullable<RunWorkerOptions['options']['assets']>
  >;
  /** Cycle-scoped abort signal; cancels this task without closing the pool. */
  signal?: AbortSignal;
};

export type PoolOptions = {
  rss?: RssTrace;
  workerEntry: string;
  prewarm?: 'forks' | 'threads';
  maxWorkers: number;
  minWorkers: number;
  isolate: boolean;
  /** Recycle after this many bytes of RSS (forks) or V8 heap (VM pools). */
  memoryLimit?: number;
  execArgv?: string[];
  /**
   * Whether to forward worker stdio to the host process. Defaults to `true`
   * to preserve Tinypool parity (native crash logs / warnings stay visible).
   * Set to `false` in tests that intentionally write crash-like output to
   * stderr so the simulated noise doesn't leak into the host log.
   */
  forwardStdio?: boolean;
  /** Receives each distinct environment prebundle fallback once. */
  onTestEnvironmentFallback?: (fallback: TestEnvironmentModuleFallback) => void;
};
