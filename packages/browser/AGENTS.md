# @rstest/browser

Playwright-backed browser mode for Rstest. Host scheduling and dispatch live in `src/`; the in-browser runner runtime lives in `src/client/` (top-level page when headless, iframe inside `@rstest/browser-ui` when headed).

## Boundary map

```
Headed:   runner iframe --postMessage--> browser-ui container --birpc--> host --> dispatchRouter --> namespace handler
Headless: runner top-level page --exposeFunction(__rstest_dispatch__ / __rstest_dispatch_rpc__)--> host --> dispatchRouter --> namespace handler
```

Responses always return as transport replies: `HostDispatchRouter` routes inbound requests only and never initiates outbound delivery.

## Core and package boundaries

Core owns the shared run-cycle, `RunnerEventSink`, `finalizeRunCycle`, `executorCapabilities`, watch-session loop, and stdin/CLI shortcuts (see `packages/core/AGENTS.md` and `packages/core/src/coverage/AGENTS.md`). On this side of the seam:

- **Exact version lockstep**: `packages/core/src/core/browser/loader.ts` enforces an exact version match with `@rstest/core`; land cross-package internal contract changes in the same release.
- **No direct core bypass**: route all runner lifecycle events through `RunnerEventSink` (keyed by payload project name, never derived from a test path), never self-finalize or touch exit codes in the host, and never subscribe to stdin.
- **No host signal listeners**: Playwright launches pin `handleSIGINT` / `handleSIGTERM` / `handleSIGHUP` to `false` after user options, and project dev servers run in `middlewareMode` so core remains the sole signal owner.
- **Row vs reported project identity**: resolve instances only through core's `resolveBrowserInstances` (from `@rstest/core/internal/browser`). Browser-internal wire identifies a row by `(projectName, instanceName)` (where `instanceName` is `browser.instances[].name ?? browserName`); core-facing payloads carry `reportedName` as `project`.
- **Single-source config validation**: declare `RuntimeConfig` browser compatibility in core's `executorCapabilities` table rather than hand-maintaining lists in `src/configValidation.ts` (within the ignored-key set, only `coverage` has a bespoke V8/Chromium guard).

## Host security boundary

- **Session token isolation**: `wsToken` gates the headed WebSocket server and `/__open-in-editor`. `@rstest/browser-ui` must strip `wsPort` and `wsToken` before forwarding config to runner iframes so test code cannot reach host WS RPC or `/__open-in-editor`.
- **Host-authoritative FS scoping**: every browser-reachable host FS path (snapshot RPC, `Locator.setInputFiles`, `/__open-in-editor`) must pass through `assertPathWithinRoot` in `src/hostSecurity.ts`. Transport gates overwrite `target.projectName` host-side; dispatch handlers must resolve `projectRoot` from `target.projectName`, never client-supplied `args.projectName`. Keep binary snapshot writes host-internal (outside `SnapshotRpcMethodArgs`).

## Cross-boundary invariants

- **Headed run identity & settlement** (mechanism in `src/headedRunRegistry.ts` and `packages/browser-ui/src/core/frames.ts`): `HeadedRunRegistry` is the single mint and acceptance gate for headed `runId`s, carried on `RunnerEnvelope` beside payloads so transport identity never reaches reporters or blobs. Never derive run identity from a frame URL, DOM, React state, or test path, and keep the runner URL identity-free (headed HMR degenerates to a full iframe reload). Any new path that can make a runner unreachable requires a settlement obligation in `HeadedRunRegistry`; wait on settlement, never serially on the timeout-less host-to-container reload RPC.
- **Browser pool & lease order** (`src/launchPool.ts`): `launchPool` is the sole owner of browser processes. `createBrowserRuntime` may call `launchPool.prewarm` for non-empty headless launch keys after `buildProjectServer` starts compilation (never for `configOnly` or headed specs, within `cap`, and never evicting) so Playwright loading and browser cold launch overlap `waitForBuilds`; the surrounding `catch` must await `launchPool.closeAll()` so compile or WebSocket startup failures never leak prewarmed processes. Headed launches are pinned outside the headless cap. To prevent pool deadlocks, acquire any shared file slot before acquiring a lease, hold at most one lease per worker, and release a lease only after its contexts have closed (except an abandoned teardown, where closing an evicted browser closes the context too).
- **Empty watch startup**: added-file pickup depends on two coupled halves staying true together — the watch manifest always emits an include-glob `import.meta.webpackContext` per project, and `planWatchRerun` treats empty to non-empty as a rerun. Startup readiness must wait for compiler stabilization and defer out of `afterDone` via `process.nextTick` so Rspack reattaches its watcher first.
- **Watch `ModuleGraph` invalidation** (`src/watchInvalidation.ts`): `collectBrowserWatchReachability` must run synchronously inside `onAfterDevCompile` before any `await` (yielding lets a concurrent `invalidate()` destroy the Rust `CompilationId`), and browser watch pins `usedExports: false` and `concatenateModules: false` so module identities stay invariant across chunk layout and `lazyCompilation` changes.
- **Non-blocking rebuild signals & Promise-identity folding**: rebuild triggers must not await the watch cycle inside the dev-compile hook (the bundler drops its watcher while the hook is pending), and cancellation belongs at the signal once work is known, not at the trigger. `createBrowserWatchCoordinator` binds queued lane targets to core's `onInvalidate` return value by Promise reference equality (`src/browserWatchCoordinator.ts`) — keep intermediate `onInvalidate` forwarders non-`async` so folded cycles preserve identity.
- **Row-free watch file sets**: watch file-set entries track `(projectName, testPath)` without `instanceName`, so stale failure-screenshot cleanup must sweep every instance directory of that project.
- **Runner runtime & `import.meta.rstest`** (`src/client/runner.ts`): the native Rspack rewrite calls an optional resolver installed by the runner realm (`RSTEST_IMPORT_META_GLOBAL_KEY`); collection reuses one page and evicts only the test entry about to be collected before loading it, while headless `isolate: false` runs also evict setup modules before each file (resolved via weak module IDs in the virtual manifest). Under `isolate: false`, the runner also exposes `Symbol.for('rstest.browser.beforeTestCleanups')` (`Map`) on `globalThis` and replays registered cleanups as root `beforeEach` hooks on subsequent reused files so cached framework adapters (such as `@rstest/browser-react`) keep per-test auto-cleanup. Runner code never accesses the filesystem directly; proxy through dispatch namespaces.
- **Real timers in client runtime** (`src/client/`): client code shares the test page's `globalThis` where `rstest.useFakeTimers()` hijacks timer globals. Capture native timers via `setRealTimers()` at runner startup before waiting on config or running tests, and schedule framework timers (`src/client/runner.ts`, `src/client/dispatchTransport.ts`, `src/client/viewport.ts`) through `getRealTimers()` from `@rstest/core/internal/browser-runtime` (lint-enforced via `no-restricted-syntax` in `rstack.config.mts`).

## Provider support and public types

- **Playwright only**: keep the public provider choice closed until another provider has a concrete user need; do not generalize shared config, protocol, or scheduling for hypothetical providers. Keep `browser.providerOptions` opaque through core config and decode Playwright fields inside `src/providers/playwright/`.
- **Declaration hygiene**: never export Playwright-owned types or reference the optional `playwright` peer from public declarations. Because API Extractor strips `declare module '@rstest/core'` during `.d.ts` bundling, mirror any new client module augmentation in `client.d.ts` (verified by `tests/publicTypes.test.ts`).

## Commands

```bash
pnpm --filter @rstest/browser build
pnpm --filter @rstest/browser dev
pnpm rstest packages/browser/tests/launchPool.test.ts   # Single unit test from repo root
```

Run browser behavioral tests via `e2e/browser-mode/` (see the `testing` skill).
