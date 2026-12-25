# Coverage pipeline

Coverage spans three packages: `@rstest/core` owns the `CoverageProvider` contract (`../types/coverage.ts`), the run-cycle merge, and the report stage; `@rstest/coverage-istanbul` and `@rstest/coverage-v8` each implement the contract plus an Rsbuild instrumentation plugin. Package-specific constraints live in `packages/coverage-istanbul/AGENTS.md` and `packages/coverage-v8/AGENTS.md`.

## Data flow

- **Node**: each worker builds its own provider instance and prefers `collectRaw` when the provider also implements `mergeRawCoverage` (immediate folding into the cycle map) or `resolveRawCoverage` (deferred conversion). A null raw result falls back to full in-worker `collect`. Providers whose worker collection reads runtime globals without source text declare `needsCollectAssets = false` so workers skip decoding loaded asset buffers and can evict finished test entry assets under `isolate: false`. The pool strips coverage from results before reporters and forwards it to executor callbacks. Bind known structures (the `(path, hash)` identities already folded by the host) and immediate folds to the same cycle map. Sample known structures when the runner sends a run task, not when tasks are eagerly built before slot acquisition. A missing list means full payloads. Immediate providers must omit `resolveRawCoverage` to preserve older cores' fallback to `collect`. Otherwise the executor buffers raw payloads for `resolveRawCoverage`, through `foldRawCoverage` when the provider implements it so the buffer grows with distinct scripts rather than test files; the fold must not mutate the incoming payload, which bundle-coverage debug output still references.
- **Browser**: Istanbul copies `globalThis.__coverage__` onto each file result and `buildBrowserCoverageMap` folds them into one map at outcome assembly. With Chromium + Playwright, the host collects V8 ranges for each page, attaches the generated bundles and source maps as raw payload resources, and lets the shared finalizer remap them host-side. Browser config validation rejects V8 only for non-Chromium browser projects; it deliberately skips the `list` command, which never collects coverage.
- **Finalize**: `finalizeRunCycle` merges outcome maps and resolves raw v8 batches host-side (`resolveAndMergeRawCoverage`). Normal runs then report through `generateCoverage`: filter → untested-file backfill → `generateReports` → thresholds (negative threshold values mean max-uncovered-count). Blob runs defer that stage only when the provider advertises `supportsDeferredCoverageFinalization`; older providers serialize collected coverage first, then retain their shard-local finalization.
- **Providers**: istanbul instruments at compile time by pushing `swc-plugin-coverage-instrument` into the SWC rule; v8 does not instrument source — its plugin configures `splitChunks.maxSize` and caches per-environment SWC transforms (`packages/coverage-v8/src/plugin.ts`), while runtime collection profiles via `node:inspector` and converts payloads host-side with `@swc-next/parser` / `@swc-next/walker` AST + source maps.

## Key invariants

- Coverage stripping differs by path. Node strips at the pool before reporters or state see results. Browser results carry `result.coverage` through the sink during the run and are stripped retroactively when the cycle map is folded (the browser executor's outcome assembly, or the host's per-rerun outcome assembly in watch) — reporters DO observe browser coverage at `onTestFileResult` time.
- Worker provider `cleanup()` runs in `finally` per file; istanbul's cleanup deletes `globalThis.__coverage__` — skipping it double-counts hits on non-isolated reruns.
- The v8 worker provider keeps one inspector session per worker, shared by every per-file provider instance; no per-file step may stop precise coverage, disable the profiler, or disconnect: each switches the whole isolate to best-effort coverage, after which code compiled earlier reports function counts only.
- Host full and immediate raw folds must contain merge failures: use core's logger and raise the context-local exit status, preserving pool completion and cycle results for reporting. The CLI owns mirroring that status to the process; programmatic runs must not change the host process exit code.
- Report-stage failures are caught and raise the context-local exit status, but the raw-resolution seam inside `finalizeRunCycle` rethrows — a resource-load rejection propagates out of finalize instead of downgrading.
- `cleanCoverageReports` must stay on the test-run lifecycle, never an rsbuild compile hook — browser-only mode has no node rsbuild instance and `--passWithNoTests` races the hook.
- Memory bounds in `generateCoverage` are deliberate: projects are processed sequentially and untested files in small batches. Do not parallelize.
- Blob coverage from capable providers is deliberately pre-finalization: shards never scan the same untested files or check thresholds independently. `merge-reports` is the sole owner of filtering, backfill, reports, and thresholds for that unified blob workflow; providers without the capability retain the legacy per-run finalization path.
- Runtime `wrapperLength` applies only to bundled assets. Preserve it with raw coverage through host folding; source maps and AST locations stay in bundle coordinates, while V8 counter lookups use runtime coordinates. An explicit zero must override the legacy-core fallback.
- The reporting provider (main process) and the worker collection providers are distinct instances — state set during collection never reaches reporting.
- Every browser cycle reports through the shared finalize, on both commands and in every watch shape — there is no bespoke report path left. Watch coverage is per-cycle on both transports: each report covers only the files that cycle ran, so the fold that produces a cycle's map must never widen past the cycle's own results.

## Coupling points (change both sides)

- A new `CoverageProvider` member → both provider packages plus the worker call sites in `../runtime/worker/runInPool.ts`.
- Each provider package entry must export `{ CoverageProvider, pluginCoverage }` — both are destructured by `loadCoverageProvider` under exactly those names.
- Keep shared counter addition and shape comparisons in both providers' `createFastCoverageMap` aligned; Istanbul additionally invalidates hashes after native unions because its raw transport uses hash equality as structural identity. Keep both providers' `mapWithConcurrency` behavior aligned.
- Bumping `swc-plugin-coverage-instrument` ↔ `COVERAGE_MAGIC_VALUE` used by istanbul's `readInitialCoverage`.
- `ExecutorCycleOutcome.coverage` shape: producers (node executor, browser executor) ↔ consumer (`finalizeRunCycle`).

## Gotchas

- `createFastCoverageMap` monkey-patches merge to sum hit counts in place when shapes match — retained file-coverage objects are mutated rather than copied; never assume istanbul's copy-on-merge semantics.
- v8 `collect`/`collectRaw` are one-shot per `init`; raw payload conversion destroys its input as it goes to cap peak memory — payloads cannot be replayed.
- istanbul's `readInitialCoverage` brace-matches around a magic value and VM-evaluates the extracted object literal — it depends on the exact generated-code shape, not on parsing.
