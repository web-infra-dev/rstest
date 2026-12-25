# Node worker pool

`packages/core/src/pool/` runs and collects test files across `forks`, `threads`, `vmForks`, and `vmThreads`. `createPool` is the sole public seam (called by the node executor and `rstest list`: one pool per run, one `runTests` call per project).

## Layering & data flow

- **Strict layer roles**: `Pool` schedules (slots, worker ids, LIFO idle reuse); `PoolRunner` owns one worker's lifecycle state machine, birpc transport, and task attribution; `PoolWorker` (`workers/`) stays transport-only. Entries arrive perf-sorted and claim the next free slot (pull-based).
- **Tagged IPC**: all IPC crosses `protocol.ts` tagged envelopes (host silently drops untagged messages). Lifecycle events flow worker → birpc → `sinkToRuntimeRpc(RunnerEventSink)` → `stateManager` + reporters.
- **Crash & OOM retry path**: worker/pool lifecycle failures become failed file results (`workerErrorToResult`), replaying running cases to reporters only (not `stateManager`), while asset loader failures propagate. Live IPC write failures never retry (`rstest#1142`).
- **OOM retry containment**: non-Windows fork `SIGKILL` retries settle inside `Pool.dispatch` (`MAX_OOM_ATTEMPTS` at queue head; last retry drains idle workers and blocks new claims). `RunnerEventSink.discardAttempt` drops provisional state/blob tracks so only the final result reaches summaries, coverage, and cache; bail still counts provisional failures immediately.

## Key invariants

- **Cancellation & sync slot claim**: host cancellation raises `closing` via `interrupt()` before deferred rejections synthesize crash results. `acquireRunner` must claim slots synchronously (no `await` before queueing) to preserve perf-sorted enqueue order.
- **AIMD & OOM guards**: fork claims (including idle reuse) obey the AIMD ceiling. Set the host stop latch synchronously before queued teardown so SIGTERM escalation never triggers OOM retry; `SIGABRT`/V8 heap exhaustion and Windows exits stay normal crashes.
- **Poisoned-runner isolation**: set `crashed` before rejecting a task so `isolate: false` never recycles a poisoned runner; workers hitting fatal internal errors send `fatal_error` and rethrow to exit.
- **Host-owned signals & exit**: workers never install a SIGTERM handler that defers exit (`rstest#1275`). Fork workers ignore SIGINT via a listener (staying in the session process group so Ctrl+C lets the host finalize cleanly) and exit on IPC disconnect to prevent orphans.
- **Worker IDs, birpc & `buildId`**: `RSTEST_WORKER_ID` stays bounded in `[1, maxWorkers]` and frees only after process exit. birpc timeouts are disabled (an unresolved host RPC hangs forever). Thread `buildId` into tasks to flush worker rebuild caches without breaking cross-project `isolate: false` sharing (`rstest#1376`).
- **Environment & color reuse keys**: non-VM `isolate: false` reuse requires an exact `environmentKey` (config, module/bundle identity, raw `FORCE_COLOR`/`NO_COLOR`). VM workers prefer an `environmentKey` match and fall back to matching color env; idle floors count only compatible workers, and only `environmentKey` crosses IPC.
- **VM dynamic-import isolation**: keep VM-only implementations behind dynamic imports reached only from VM pools so `forks` and `threads` never eagerly load VM modules or side effects.

## Coupling points & asset delivery

- **Protocol & color seams**: keep `WorkerRequest`/`WorkerResponse` (`protocol.ts`) aligned with `../runtime/worker/index.ts` and `poolRunner.ts`; keep `PoolWorkerKind` aligned with `createPoolWorker`; keep the `tinyrainbow` alias in `packages/core/rstack.config.mts` so `applyRuntimeColors` reaches `@vitest/expect`.
- **Node execArgv**: `getNodeExecArgv()` appends required `--disable-warning` flags last so user `pool.execArgv` cannot override them.
- **Dual in-memory asset paths**: non-federation forks/threads use eager per-attempt loading (host retains only a loader while queued, drops bytes after send, preserves pre-send OOM failures across loader `await`); VM/federation use lazy `rpc.getAssetsByEntry` with `workerCacheLimit` (bypassed in bundle-coverage debug runs) and `buildId` invalidation.
- **Transport encodings & disk reads**: both paths pass bytes through `prepareAssetFilesForIPC` (consumers read via `getAssetText`; Bun forks force JSON IPC with base64 non-UTF-8 assets and plain UTF-8 source maps, while Node/threads send raw-deflate source maps decoded lazily via `decompressSourceMap`). Use worker disk reads only when the resolved environment writes every asset to disk.

## Teardown & memory gotchas

- **Pool shutdown**: `minWorkers` is an internal idle floor, never a reuse cap. Non-watch runs call `drainIdle()` only after all projects finish enqueuing (accounting for `globalSetup`) and close the pool before `finalizeRunCycle`; `Pool.close()` memoizes teardown while only the first caller drains `workerStopErrors`.
- **Stop semantics & stderr**: fork stop escalates SIGTERM → SIGKILL; thread stop calls bare `terminate()` (`force` is a no-op). Reset stderr per task on reused workers, defer rejection briefly so stderr settles, and truncate head+tail.
- **Memory & RSS diagnostics**: recycling samples come from `memoryLimit`; RSS diagnostics come independently from `start.traceRss` using real timers (never feeding recycling). Thread RSS is process-wide while heap is per-isolate; pair samples and exits by PID + thread id because worker ids reuse.
