# @rstest/core

Core testing framework for Rstest.

## Subsystem map

- `src/cli/` — CLI parsing and the CLI → config merge
- `src/api/` — public instance API; capture reporters copy reporter payloads into host-safe return values
- `src/core/` — run orchestration: Rsbuild integration, executor seam, scheduling, state management
- `src/core/browser/` — core-side browser-mode detail (load boundary, browser-side run planning, pre-cycle globalSetup stage)
- `src/core/plugins/` — Rsbuild/Rspack plugins (mock seam, externals, entry assembly)
- `src/runtime/` — test-side runtime: expect, spy, fakeTimers, fixtures, runner, worker entry
- `src/reporter/` — output reporters
- `src/pool/` — node worker pool; read `src/pool/AGENTS.md` before touching the cross-process contract
- `src/coverage/` — coverage integration; read `src/coverage/AGENTS.md` before touching the cross-package contract
- `src/types/`, `src/utils/` — shared types and utilities

## CLI/API construction

`resolveRunnerInputs` owns configuration-source resolution and `buildResolvedRunner` owns selection plus context construction. The public instance API is the CLI's target driver; commands not migrated yet may call this shared chain directly. Every change must narrow the gap between those drivers: expose new CLI needs as public observations or capabilities rather than adding CLI-only execution paths.

When a CLI command migrates to the public `createRstest`, config discovery, the CLI → config merge, the agent reporter default, host exit code, and error printing stay in `src/cli`; never add them to the engine or the public API to make a migration easier.

`NormalizedConfig` is exported from `@rstest/core/api` as the type of `RstestContext.config`, so changing its shape is a public API change.

`@rstest/core/api` shares public types with `@rstest/core` rather than duplicating them in its bundled `.d.ts`: `tsconfig.dts-bundle.json` points API Extractor at a short-lived `node_modules` stub managed by `externalSelfDtsStubPlugin` in `rstack.config.mts` so self-imports stay external. Modules reachable only from `src/api/index.ts` must import shared public types from `'@rstest/core'` instead of `'../types'`, using `import type` plus a separate `export type` when re-exporting so API Extractor preserves type-only imports; modules reachable from `src/index.ts` (such as `src/config.ts`) must never self-import `'@rstest/core'`. Keep `dist` and `.rstack` in `watchOptions.ignored` to prevent watch-mode rebuild loops, and keep mapping `'@rstest/core'` to `src/index.ts` in `tests/tsconfig.json` so type-aware lint never splits `src/` across live source and a stale build.

Internal types referenced by public `@rstest/core` or `@rstest/core/api` signatures must stay `type` aliases (so consumer `tsc --declaration --strict` expands them inline instead of failing with `TS4023`/`TS4058`) unless intentionally exported as part of the public API; recursive public assertion aliases must use inline mapped object types rather than `Record<K, Self>` to avoid `TS2456` collapsing to `any`. Guard new public signatures and cross-entry changes in `tests/publicTypes.test.ts`, which compiles consumers with `skipLibCheck: false` under both `Bundler` and `NodeNext`.

The CLI carries process-level behavior (`embedded`, installer confirmation, and exit-code mirroring) through `createRstestInstance` in `src/api/createRstest.ts`; these never enter the public `CreateRstestOptions`. Engine error paths throw instead of printing and exiting, whatever `embedded` is. The CLI config-restart watcher (`src/cli/restart.ts`) is armed before `watch()` resolves — otherwise an edit during the first cycle is dropped — at the accepted cost that such an edit restarts only after that cycle; it watches only the projects `--project` selected, and tears down through the returned watcher, never the engine.

`CommonOptions` derives from `RunOptions` plus the creation-time flags (`config`, `configLoader`, `root`, `teardownTimeout`) and `cac` scalar/string overrides (`pool`, `coverage`); add new run-cycle flags to `RunOptions` so the CLI inherits them through that derivation, and keep CLI-parser widening on `CommonOptions` rather than loosening public `RunOptions`. Keep `teardownTimeout` out of `RunOptions` because it only controls the CLI process exit, which the public driver never performs.

`createTraceController` alone decides what `embedded` changes to tracing; the written file paths reach `TestRunResult.trace` through the API result capture, never through reporter payloads, and must be readable before the cycle-end listener resolves the result.

## Executor contract (node + browser isomorphism)

Core owns the run-cycle contract shared by the node pool and `@rstest/browser`:

- `finalizeRunCycle` is the single finalize implementation for node-only, browser-only, and mixed runs, on both commands: it reduces each executor's `ExecutorCycleOutcome` into the run verdict (merged results, coverage merge + report, reporter `onTestRunEnd`, exit code, bail message). A non-watch run exits through it exactly once; a watch run passes through it once per cycle. Only a cycle or the fatal-signal registrar may write the exit code.
- `RunnerEventSink` is the single event pump for runner lifecycle events on both transports (node pool RPC and browser dispatch). One sink per project, bound to that project's `normalizedConfig`, feeding `stateManager` and reporters. No direct reporter/`stateManager` fanout anywhere else.
- `executorCapabilities` declares the per-executor disposition (`supported` / `ignored-warn` / `error` / `stripped`) of every `RuntimeConfig` field. Adding a field without a row is a compile error; the browser wire projection (`projectRuntimeConfig`) keeps its own hand-written field list, held in lockstep by `tests/core/executorCapabilities.test.ts`.

## Cross-cutting invariants

Contracts between modules or processes — not readable from any single file.

### Run cycle (`src/core`)

- Reporter `onTestRunStart` and `onTestRunEnd` fire as a pair or not at all. In watch mode the run opens lazily through `InternalContext.openReporterRun`: the runner event sink awaits it ahead of its first reporter fanout, and the driver awaits it after the cycle when the outcome still has something to report (an error, a deleted file) or the scope was the user's (`mode: 'all'`). A rebuild that reaches no test opens nothing and prints nothing.
- Once reporters have been notified of run start, `finalizeRunCycle` runs; a rejected cycle becomes a `'setup'` outcome, except a rejection while interrupted is the interrupt, not a run failure. On the first watch cycle, a `'setup'` outcome ends the session after finalize: a single error is rethrown as-is, several as `AggregateError`. Later-cycle setup failures finalize without ending the session.
- Exit codes never downgrade: a later zero must not clear a prior non-zero.
- The single fatal-signal registrar must interrupt before release so executor `interrupt` raises the node pool's `closing` in the tick the host observes the signal, then release in this order: executors → `globalTeardown` → `finishCycle` → reporter `onExit`.
- File filters are plain strings everywhere: a filter wrapped in matching quotes is an exact path, and `--related`/`--changed` express their resolved paths that way.
- `stateManager` reset is core-owned (top of a non-watch run, or `prepareWatchCycleState` ahead of every watch cycle, a session's first included) — executors never reset it, so bail reads stay cycle-scoped even where two executors' first cycles bracket one startup. The snapshot summary is the one half a first cycle keeps, because the update-snapshot shortcut reads whatever the last cycle produced and the browser's first cycle would otherwise clear what the node's just left.
- `@rstest/browser` is version-locked to core and loaded through the core-owned `BrowserHostModule` contract; the browser package constrains its exports against it via `satisfies`.
- Reporters never see browsers. `resolveBrowserInstances` is the single resolver of a project's browser instances (raw `browser.instances`, CLI `cliInstances`); `--browser.instances` only filters configured instances by effective instance name (`name ?? browserName`) or `browserName` (`selectCliInstanceProjects` drops browser projects with no match and rejects filters matching no selected browser project). Each instance is reported as a project named `<project> (<instanceName>)` when the project configures several instances or sets a custom `name` (even when `--browser.instances` narrows the run to one), else the project's own name. Every reporter-facing payload carries that reported name as `project`, and `getReportedProjects` is the project list reporters receive — no core identity (task ids, `stateManager` keys, blob keys) carries a browser field.
- Reporter output is sorted by `testPath`, deliberately decoupled from the perf-first execution order (failed-first, then longest-processing-time). Don't "fix" one by changing the other.

### Watch mode

- Cycle-scoped watch support is the default and carries no marker: every feature is expected to hold under `rstest watch`, so only the two exceptions declare themselves — explicit rejection before anything runs, and documented degradation. A feature that misbehaves in watch without one of those markers is a bug to fix, not an undeclared stance.
- Reject only when watch semantics are undefinable (an inherently one-shot concept), never merely unimplemented — and a rejected option must stay unreachable from every other config layer (config file, plugin hooks).
- A degradation counts only when marked twice, for the two audiences that would otherwise misread it: in code at the site that skips the work, so the next reader of that branch does not take it for a bug; and where the user meets it — a runtime message at the point of use, or the en/zh website docs when the run stays silent. A degradation neither audience can find is a bug, not a stance.
- Browser projects' `globalSetup` runs once per watch session, before the initial browser cycle and before the node dev server starts: its environment change-set is stored on the context and composed into both node workers and the browser launch, so a node cycle dispatched first would miss it. The node dependency check runs ahead of the stage in turn, so a node project that cannot run rejects the session before user setup runs. Reruns reuse the context-local change-set, and teardown drains with the watch teardown; the en/zh `global-setup` docs state all three.
- The node watch trigger holding its dev-compile hook for the whole cycle — and so losing test files created or deleted in that window — is a gap to close too, not a degradation, so it carries no user-facing marker: there is no stance to declare, only an unclosed one. Closing it means resolving the affected scope inside the hook and handing it to the cycle the way the browser transport already does, so the one destructive stats pull still happens once per compile. Anything short of that (a per-executor queue, a shorter cycle) leaves the window open.

### Browser orchestration (`src/core/browser`)

- `src/core/runTests.ts` stays a coarse orchestrator: planner resolve → construct the executors the plan calls for → drive them → finalize. Every run shape — node-only, browser-only, mixed — walks that one assembly and differs only in which executors the plan produced; don't add a shape branch above or below it. Browser-mode detail lives under `src/core/browser/` behind the `BrowserHostModule` load boundary, never inline in the orchestrator.
- One planner (`src/core/execution/planner.ts`) is the init barrier for both commands: `runTests` and `listTests` each resolve through `createTestPlanner`, inside which both sides' `modifyRstestConfig` hooks fire (the browser's via a files-only discovery boot), so no executor is constructed against a plan still moving. The browser-side `src/core/browser/runPlanner.ts` is constructed and spent inside it — never hold a second planner to keep in step, and never give `listTests` a project-subset or shard decision of its own: every past list-only filter ("have the hooks run yet?") re-derived settlement from proxy signals and broke one config-shape at a time. The shard banner is planner-owned too — resolution only records counts, and the planner announces once after the barrier.
- Apart from the planner-owned shard banner above, the engine's list collection never writes to process streams. Collection-produced failures leave public `listTests` only as `ListTestsError`, with source-mapped `SerializedError` values captured before resources close; the CLI alone renders successful `ListedTest[]` values or `ListTestsError` failures.
- The cold-start gate is a planner condition, not an orchestrator branch: zero node projects ⇒ the planner skips `prepareRsbuild` and returns no `nodeBuild`, and the orchestrator constructs a node executor exactly when a build came back. The gate is pinned inside the planner (`tests/core/planner.test.ts` spies on `prepareRsbuild`); re-deriving "is this browser-only?" in `runTests` is the shape the second-assembly regression returns in.
- Watch is one core-owned loop (`src/core/watch/watchSession.ts`): an executor signals `TestExecutor.onInvalidate` with its scope already resolved, and core answers with reset → `runCycle` → `finalizeRunCycle` → next trace buffer → ready banner. Cycles queue, so two never interleave on the shared `stateManager`; a burst folds into the queued cycle only among same-kind triggers with matching `updateSnapshot`, and a fold unions file lists and nothing else — one trigger kind's state (e.g. `u`'s `updateSnapshot`) must never reach files another trigger chose. A trigger that resolves to no work must not signal. Keep `TestExecutor.onInvalidate` forwarders non-`async` so folded cycles return the exact same Promise reference to `packages/browser/src/browserWatchCoordinator.ts`.
- One tracked fold gap remains (not a stance): the node trigger still holds the dev-compile hook for its whole cycle (the Watch mode section tracks it) because its stats pull consumes a compile's changes exactly once.
- In watch the browser executor loads early — loading validates its config and can fail on a version mismatch, and the shared teardown and stdin owner close over it — but the **launch** (the first browser cycle) waits until node run resources are up, so a node dependency failure never leaves a browser mid-launch. `ensureRunResources` stays a required member of the node executor's own type, not an optional member of the shared seam `@rstest/browser` is version-locked to.
- An empty browser watch launch keeps the CLI alive through its session and prints the ready banner so added test files can run, without raising the exit code; browser globalSetup runs even with zero entries because the session will run files added later, while non-watch keeps the entry gate.
- Compile callbacks deliver initial rejection through the driver's first-cycle Promise rather than throw into the compiler's fire-and-forget failure hook. Fatal bundler outcomes finalize and close the session through the driver; ordinary test compile errors keep watching. Mixed watch awaits browser startup rather than booting it in the background.
- Core is the single stdin/CLI-shortcuts owner for every watch shape (mirrored in `packages/browser/AGENTS.md`); `f`/`a`/`u`/`t`/`p`/`c`/`q`/`h` work across node-only, browser-only, and mixed watch. Rerun keys arm once every executor of the run has a _settled_ first cycle — settled, not succeeded — behind one gate that the prompt-opening `t`/`p` also check before asking for input. Startup failures close the session and release its shortcuts.
- Watch planning keeps compiler/discovery entry graphs unfiltered (node compiler environments and browser watch disk-entry tracking). Startup filters and interactive `p` selections narrow executor cycles only, and `a` clears both `testNamePattern` (on root and every project config) and file filters across both executors while reusing the existing compiler graph.
- `src/core/environment/isBrowserProject.ts` stays outside `src/core/browser/` on purpose: it is the shared routing predicate every node-path module reads, not browser-mode implementation.
- Browser projects run their own pre-cycle `globalSetup` stage (`src/core/browser/globalSetupStage.ts`), distinct from the node `src/core/execution/globalSetup.ts` — don't merge the two.

### Config merge (`src/cli`)

- A later/CLI layer overrides only the leaves it sets — it never wholesale-replaces a nested object an earlier layer owns.
- `browser` (including `providerOptions` and per-instance `providerOptions` / `expect` overrides) merges with `plainDeepMerge`, NOT `mergeRsbuildConfig`: it carries opaque third-party data (Playwright options), so functions/arrays/class instances must be replaced as leaves, not chained/concatenated/cloned. Never re-add a `{ ...merged.browser, ...config.browser }` or `{ ...defaults.providerOptions, ...instance.providerOptions }` spread.
- CLI options apply to **every** config layer (root and each project), not once.
- Wildcard object options (`--browser.*`, `--source.*`, `--dev.*`, `--output.*`) must be registered in `allowedWildcardOptions` in `src/cli/commands.ts`; `coverage` and `pool` bypass that allowlist through their own normalize passes. When changing merge behavior, add a test asserting sibling/nested keys survive a partial override.
- The host's `PROJECT_LOADER` is read only from the root config, before `clonePlainConfig` drops its symbol key. A loader result and an `rstest.config.*` result share the post-processing in `resolveProjects`; branch only where the config is loaded.
- `--coverage.exclude` appends to the config's exclude list while `--coverage.include` replaces it. The asymmetry is asserted explicitly in `tests/cli/init.test.ts` (PR #1336), but no written rationale exists — treat it as behavior to preserve, and don't "align" the two without a maintainer decision.

### Mock/build seam (`src/core/plugins`)

- `rs.mock` hoisting/rewriting happens at build time inside rspack's native `RstestPlugin`; registration happens at runtime inside the injected `mockRuntimeCode.js` registry. The `rstest_*` member names are the wire contract between the two — renaming either side alone breaks mocking.
- Setup files and test files must share one webpack runtime chunk — mock state lives on that runtime's `__webpack_require__`.
- Base64 JavaScript `data:` URL setup entries are materialized as absolute virtual modules before entry assembly; setup state, cache control, `VirtualModulesPlugin`, and coverage excludes must use that same materialized path. Virtual setup code executes but is intentionally not collected as coverage. Derive these automatic coverage exclusions only from registered virtual modules; adding real setup paths here leaves stale exclusions when config hooks replace setup entries.
- `@rstest/core` must stay external to the runtime-published global: hoisted callbacks run above bundled imports, so a bundled provider module would load too late. On Node, every value export of `src/index.ts` must be readable through that global — runtime members come from the API object and the rest from lazy getters kept in lockstep by a compile-checked list, so accessing the global at worker startup never loads the package.
- Under `isolate: false`, cache control invalidates only the test entry currently being dispatched. Clearing every discovered entry before every file breaks once-per-worker dependency state.
- Raw runtime/loader files resolved via `__dirname` at build time ↔ the dist copy list in `rstack.config.mts` — adding/renaming one requires updating both.

### Test runtime (`src/runtime`)

- VM compatibility is scoped by the supported-loading table and realm boundaries in `website/docs/en/config/test/pool.mdx` and its Chinese counterpart. Adding a module format, loader hook, or new realm-conversion category requires an explicit scope decision, not an incidental review fix. Bugs within an already supported path need regression coverage, not a new disclaimer.
- For VM loader compatibility changes, compare the affected path against native Node under the same launch options and supported Node versions. Resolution and VM execution capability are separate: do not select a different package entry just because the native-selected entry cannot execute in the VM.
- Everything in `src/runtime/` executes inside the test execution context (forks child, worker thread, or browser page — browser-safe parts re-exported through `src/browserRuntime.ts`), never in the host CLI process.
- Live-binding contract: under `isolate: false` one worker runs many files while user modules persist, so every injected API member is built once with a stable identity and resolves the running file's `FileContext` at call time — never as a per-file closure.
- A new `Rstest` API member → add to `globalApiList` (compile-enforced exhaustiveness) and export a forwarder in `src/runtime/api/public.ts`.
- A new `RunnerHooks` callback → forward it in `runInPool`'s hooks object and in the browser client entry (`packages/browser/src/client/runner.ts`), which builds its own hooks.
- The worker boot path is a separate build lib: `src/runtime/worker/index.ts` bundles its whole static graph — including shared helpers like `src/utils/assetFiles.ts` — into one chunk. Keep cold-path dependencies and Node builtins off that static graph by loading them on first use (`worker-fake-timers.cjs` / `worker-source-map-support.cjs`, dynamic `import()`, or `createRequire(import.meta.url)` for builtins); even a tree-shaken top-level builtin import in a shared helper stays emitted as a side-effect import at worker startup. The worker-only loader variants (`src/runtime/api/fakeTimersLoader.node.ts`, `src/runtime/api/snapshotLoader.worker.ts`) are selected by `resolve.alias` in `rstack.config.mts`; the browser runtime keeps loading its own default `.ts` variants as lazy chunks. Renaming any of these files, the `__RSTEST_WORKER_BUILD__` define, or the required `.cjs` paths needs the build config and the runtime require sites changed together.

### Reporters (`src/reporter`)

- Reporters are passive consumers: `RunnerEventSink` updates `stateManager` before reporter fanout, so TTY renderers read state, not event payloads.
- `BuiltInReporterNames` is derived from `keyof BuiltinReporterOptions`, and `reportersMap` is locked to it via `satisfies`; adding a new built-in reporter requires updating both `BuiltinReporterOptions` and `reportersMap`.
- The md output format is a spec'd contract snapshot-tested in `e2e/reporter/md.test.ts` — behavior changes require snapshot updates there.
- The blob filename grammar has a single owner; `mergeReports` must keep using `isBlobFile` rather than re-encoding the pattern. Likewise both sides must key `BlobData.files` through `blobFileKey`, never by test path alone — a path is ambiguous once several projects run the same file.
- `BlobData` is a same-version wire format between `BlobReporter` and `mergeReports`: a `version` mismatch is rejected outright, never partially merged. The merge replays the reporter lifecycle from each file's recorded event track, where every event stores the payload the reporter received verbatim and replay is pure playback — never reconstruct a payload from other blob data (completeness is compile-guarded on both sides). Like sharding, the blob reporter is rejected in watch mode at reporter construction — blobs feed the one-shot merge workflow only, so a track never spans two run cycles.
- A blob stores collected coverage before report-stage filtering or untested-file backfill. Providers without deferred finalization support still serialize that collected map before running their shard-local reports and thresholds; capable providers defer reports and thresholds to `merge-reports`, which owns finalization against the unified map.

## Commands

```bash
# Build
pnpm --filter @rstest/core build          # Build via Rslib
pnpm --filter @rstest/core dev            # Watch mode build

# Test
pnpm --filter @rstest/core test           # Run all unit tests
pnpm --filter @rstest/core test -- tests/core/rsbuild.test.ts  # Single file
```

## Do

- Use `.mjs` for runtime loaders (e.g., `importActualLoader.mjs`)
- Place tests in `tests/` mirroring `src/` structure
- Use `@vitest/expect` and `@vitest/snapshot` for assertion/snapshot
- Use `picocolors` for terminal colors
- Use `pathe` for cross-platform paths

## Don't

- Don't bypass the worker pool for test execution
- Don't use `console.log` directly; use the logger utilities (sole sanctioned exception: `NonTTYProgressNotifier`'s progress output)
- Don't call timer globals (`setTimeout` etc.) directly in `src/runtime/` — user tests may enable fake timers; use `getRealTimers()` from `runtime/realTimers` (lint-enforced via `no-restricted-syntax`)
- Don't fan runner lifecycle events out to reporters or `stateManager` directly; route them through `RunnerEventSink`
- Don't add a `RuntimeConfig` field without declaring its node/browser disposition in `executorCapabilities`
