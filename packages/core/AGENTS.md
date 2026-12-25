# @rstest/core

Core testing framework for Rstest. Nested cross-boundary seams live in `src/pool/AGENTS.md` (worker pool IPC/lifecycle) and `src/coverage/AGENTS.md` (cross-package coverage pipeline).

## Architecture & CLI/API boundary

- **CLI layered on JS API**: all runner commands (`run`, `watch`, `list`, `merge-reports`) go through `createRstestInstance` (`src/api/createRstest.ts`), backed by `resolveRunnerInputs` and `buildResolvedRunner`. Expose new CLI needs as public capabilities rather than CLI-only execution paths.
- **Host vs engine ownership**: config discovery, CLI → config merge, agent reporter default, error printing, and process exit-code mirroring stay in `src/cli/` (`createRstestInstance` carries internal `embedded` / installer / exit-code flags outside public `CreateRstestOptions`). Engine paths throw instead of printing and exiting.
- **Option type derivation**: `CommonOptions` derives from `RunOptions` plus creation-time flags and `cac` string-widening overrides; add run-cycle flags to `RunOptions` and keep CLI parser widening on `CommonOptions`. Keep `teardownTimeout` CLI-only because the public API never exits the host process.
- **Public `.d.ts` hygiene**: `NormalizedConfig` is exported from `@rstest/core/api` (`RstestContext.config`). Modules reachable only from `src/api/index.ts` import shared public types from `'@rstest/core'` (separate `import type` + `export type` for API Extractor via `externalSelfDtsStubPlugin` in `rstack.config.mts`); modules reachable from `src/index.ts` must never self-import `'@rstest/core'`.
- **Consumer type safety**: internal types referenced by public signatures must stay `type` aliases (expanding inline under `tsc --declaration --strict` to avoid `TS4023`/`TS4058`), and recursive assertion aliases must use inline mapped object types instead of `Record<K, Self>` (`TS2456`). Guard public signatures in `tests/publicTypes.test.ts` (`skipLibCheck: false`, `Bundler` + `NodeNext`).
- **Config-restart watcher & traces**: arm `src/cli/restart.ts` before `watch()` resolves (watching only `--project`-selected projects and tearing down through the returned watcher). `createTraceController` alone decides `embedded` trace changes; written trace paths flow through API result capture (`TestRunResult.trace`), never reporter payloads.

## Executor isomorphism (node + browser)

Core owns one shared execution assembly across node-only, browser-only, and mixed runs — never add shape branches in `src/core/runTests.ts`:

- **Single planner barrier (`src/core/execution/planner.ts`)**: `runTests` and `listTests` both resolve through `createTestPlanner` (firing node + browser `modifyRstestConfig` hooks, owning the shard banner, and gating cold-start `prepareRsbuild` when there are zero node projects). Never add list-only filters or a second browser planner.
- **Single event pump & finalization**: route every runner lifecycle event through `RunnerEventSink` (updates `stateManager` before reporter fanout) and exit every run or watch cycle through `finalizeRunCycle`. Only a cycle or the fatal-signal registrar may set exit codes, and exit codes never downgrade.
- **Capability lockstep**: declare every `RuntimeConfig` field's node/browser disposition in `executorCapabilities` (`tests/core/executorCapabilities.test.ts` locks it to browser's `projectRuntimeConfig`). Load `@rstest/browser` only via version-locked `BrowserHostModule` under `src/core/browser/`; keep `src/core/environment/isBrowserProject.ts` outside `src/core/browser/` as the shared routing predicate.
- **Reporters never see browsers**: `resolveBrowserInstances` resolves instances and `getReportedProjects` supplies `<project> (<instanceName>)` names (`project` field on payloads). No core identity (task ids, `stateManager` keys, blob keys) carries a browser field. Reporter output sorts by `testPath`, decoupled from perf-first execution order.

## Run-cycle, watch & signal invariants

- **Paired reporter lifecycle**: `onTestRunStart` / `onTestRunEnd` fire as a pair or not at all; watch opens lazily via `InternalContext.openReporterRun`, so empty rebuilds print nothing. Once started, `finalizeRunCycle` runs (a rejected cycle becomes `'setup'`, ending watch only on the first cycle; rejections while interrupted stay interrupts).
- **Signal teardown order**: the fatal-signal registrar interrupts executors first (raising node pool `closing` in the same tick), then releases in order: executors → `globalTeardown` → `finishCycle` → reporter `onExit`.
- **State & filter ownership**: `stateManager` resets are core-owned (keeping snapshot summary across a session's first cycles for `u`). File filters are plain strings everywhere (`--related`/`--changed` emit quoted exact paths). `listTests` never writes to process streams beyond the planner shard banner; failures surface as `ListTestsError`.
- **Watch contract**: cycle-scoped watch support is the default. Only reject options with undefinable watch semantics (keeping them unreachable from every config layer), and mark intentional degradations both in code and at the user boundary (runtime message or EN/ZH docs).
- **Watch loop & folding (`src/core/watch/watchSession.ts`)**: executors signal `TestExecutor.onInvalidate` with resolved scope; bursts fold only across same-kind triggers with matching `updateSnapshot` (merging file lists only). Keep `onInvalidate` forwarders non-`async` for Promise-reference identity (`packages/browser/AGENTS.md`). Note: node watch still holds its dev-compile hook across the cycle (tracked gap, not a stance).
- **Watch startup & stdin**: in watch, browser executor loads early (validating version/config) while its first cycle waits for node `ensureRunResources` / `validateRunDependencies`; empty browser watch stays alive and runs `src/core/browser/globalSetupStage.ts` (kept separate from node `globalSetup.ts`). Core owns all watch stdin shortcuts (`f`/`a`/`u`/`t`/`p`/`c`/`q`/`h`), armed once every executor settles its first cycle, while keeping compiler entry graphs unfiltered.

## Config merge (`src/cli`)

- **Leaf-level merges**: CLI options apply to every config layer (root + projects) and override only specified leaves. Merge `browser` (including `providerOptions` / per-instance overrides) with `plainDeepMerge`, never `mergeRsbuildConfig` or shallow spreads — it carries opaque Playwright options.
- **Wildcard allowlists & loaders**: register `--<ns>.*` options in `allowedWildcardOptions` / `allowedNestedWildcardOptions` (`src/cli/commands.ts`); `coverage` and `pool` use dedicated normalizers. Read `PROJECT_LOADER` from root config before `clonePlainConfig` strips symbols. Preserve the tested `--coverage.exclude` (append) vs `--coverage.include` (replace) asymmetry (`tests/cli/init.test.ts`).

## Mock/build seam (`src/core/plugins`)

- **Compiler/runtime contract**: rspack's native `RstestPlugin` rewrites `rs.mock` calls against the `rstest_*` members in `mockRuntimeCode.js` — rename both sides together. Setup and test files must share one webpack runtime chunk so mock state lives on one `__webpack_require__`.
- **Virtual setups & `@rstest/core` external**: materialize base64 `data:` setup URLs as virtual modules and derive automatic coverage exclusions only from registered virtual modules. Keep `@rstest/core` external to the runtime global (value exports exposed via runtime API + compile-checked lazy getters) and keep raw loader files in lockstep with `rstack.config.mts`'s dist copy list.
- **Non-isolated cache control**: under `isolate: false`, invalidate only the dispatched test entry so once-per-worker dependency state persists.

## Test runtime (`src/runtime`)

- **Hostile user-realm contract**: test runtime code executes inside spy-able, cross-realm user JS (forks/threads/VM/browser, with browser-safe parts re-exported via `src/browserRuntime.ts`; only small shared helpers/constants are imported by host modules). Capture intrinsics defensively, guard untrusted getters/`.stack`, and never assume same-realm `instanceof`.
- **Live bindings & API lockstep**: under `isolate: false`, injected APIs keep stable identity and resolve `FileContext` at call time. New `Rstest` APIs require `globalApiList` + `src/runtime/api/public.ts` forwarders; new `RunnerHooks` require forwarding in both `runInPool` and `packages/browser/src/client/runner.ts`.
- **VM scope**: VM compatibility follows `website/docs/en/config/test/pool.mdx` (compare against native Node; never alter package resolution because a VM cannot execute an entry).
- **Worker bundle graph**: `src/runtime/worker/index.ts` bundles its static graph (including shared utils) into one chunk — lazy-load cold deps and Node builtins (`worker-*.cjs`, dynamic `import()`, or `createRequire`). Keep worker loader aliases (`fakeTimersLoader.node.ts`, `snapshotLoader.worker.ts`) and `__RSTEST_WORKER_BUILD__` aligned with `rstack.config.mts`.

## Reporters (`src/reporter`)

- **Registry & Markdown contract**: `BuiltInReporterNames` derives from `keyof BuiltinReporterOptions` and constrains `reportersMap` via `satisfies`. Markdown output is snapshot-tested in `e2e/reporter/md.test.ts`.
- **Blob wire format**: `BlobReporter` and `mergeReports` share `isBlobFile`, `blobFileKey` (never key by path alone), and strict `version` matching. Replay is pure playback from recorded event tracks (never reconstruct payloads); reject `BlobReporter` in watch mode. Capable providers defer coverage finalization to `merge-reports`.

## Logging

- Prefer `src/utils/logger.ts` over raw `console.log` outside the interactive `rstest init` wizard and `NonTTYProgressNotifier`.
