# Coverage pipeline

`@rstest/core` owns the `CoverageProvider` contract (`../types/coverage.ts`), run-cycle merge, and report stage. Package-specific constraints live in `packages/coverage-istanbul/AGENTS.md` and `packages/coverage-v8/AGENTS.md`.

## Data flow

- **Node collection**: workers build their own provider and prefer `collectRaw` when the provider implements `mergeRawCoverage` (immediate fold) or `resolveRawCoverage` (deferred host conversion), falling back to `collect` on `null`. Providers setting `needsCollectAssets = false` skip asset decoding and evict finished entries under `isolate: false`.
- **Node host buffering**: the pool strips coverage before reporters. Bind known `(path, hash)` structures and immediate folds to the same cycle map, sampling known structures at task send time (missing list = full payloads). Deferred providers buffer via `foldRawCoverage` without mutating incoming payloads (still read by bundle-coverage debug output).
- **Browser collection**: Istanbul attaches `globalThis.__coverage__` per file and folds at outcome assembly (`buildBrowserCoverageMap`). With Chromium + Playwright, host collects V8 ranges with bundle/source-map resources for shared host-side remapping; browser config validation rejects V8 on non-Chromium projects (skipped for `list`).
- **Finalize & providers**: `finalizeRunCycle` merges maps, resolves raw V8 batches (`resolveAndMergeRawCoverage`), and runs `generateCoverage` (filter → untested backfill → reports → thresholds, where negative thresholds mean max-uncovered-count). Istanbul instruments via `swc-plugin-coverage-instrument`; V8 profiles via `node:inspector` and converts via `@swc-next/parser` / `@swc-next/walker` + source maps.

## Key invariants

- **Asymmetric stripping**: Node strips coverage at the pool before reporters see results; Browser leaves `result.coverage` visible at `onTestFileResult` time and strips retroactively during cycle-map folding.
- **Per-file cleanup vs persistent V8 session**: worker `cleanup()` runs in `finally` (Istanbul deletes `globalThis.__coverage__` to prevent double-counting under `isolate: false`). V8 keeps one `inspector.Session` per worker and never stops/disconnects it per file.
- **Error containment**: host full and immediate raw folds catch merge errors via core's logger and raise context-local exit status (CLI alone mirrors to process exit code). Report-stage failures do the same, while raw-resolution resource-load errors inside `finalizeRunCycle` rethrow.
- **Lifecycle & memory bounds**: keep `cleanCoverageReports` on the test-run lifecycle (never an Rsbuild compile hook — browser-only mode has no node Rsbuild instance and `--passWithNoTests` races). Keep `generateCoverage` sequential over projects and batched for untested files.
- **Blob deferral & watch scope**: providers with `supportsDeferredCoverageFinalization` emit pre-finalization maps so `merge-reports` owns filtering, backfill, reports, and thresholds once. Worker and host providers are separate instances; watch coverage stays strictly per-cycle on both transports.
- **Bundle coordinates**: preserve runtime `wrapperLength` through host folding — source maps and AST stay in bundle coordinates while V8 lookups use runtime coordinates, and an explicit `0` overrides the legacy-core fallback.

## Coupling points & gotchas

- **Contract lockstep**: new `CoverageProvider` members require updating both providers and `../runtime/worker/runInPool.ts`. Both packages must export `{ CoverageProvider, pluginCoverage }` for `loadCoverageProvider`, and keep `createFastCoverageMap` / `mapWithConcurrency` aligned. Keep `ExecutorCycleOutcome.coverage` aligned with `finalizeRunCycle`.
- **In-place mutation & one-shot payloads**: `createFastCoverageMap` mutates retained file-coverage objects in place on shape match (never assume copy-on-merge; Istanbul invalidates hashes after native unions). V8 `collect`/`collectRaw` are one-shot and raw resolution consumes payloads destructively.
- **Istanbul magic extraction**: bumping `swc-plugin-coverage-instrument` must stay aligned with `COVERAGE_MAGIC_VALUE` in Istanbul's `readInitialCoverage` (brace-matches and VM-evaluates the generated literal).
