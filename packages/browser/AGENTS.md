# @rstest/browser

Playwright-backed browser mode for Rstest. Host scheduling and dispatch live in `src/`; the in-browser runner runtime lives in `src/client/` (top-level page when headless, iframe inside `@rstest/browser-ui` when headed).

## Boundary map

```
Headed:   runner iframe --postMessage--> browser-ui container --birpc--> host --> dispatchRouter --> namespace handler
Headless: runner top-level page --exposeFunction(__rstest_dispatch__ / __rstest_dispatch_rpc__)--> host --> dispatchRouter --> namespace handler
```

Responses always return as transport replies: `HostDispatchRouter` routes inbound requests only and never initiates outbound delivery.

## Core & package boundaries

Core owns the run cycle, `RunnerEventSink`, `finalizeRunCycle`, `executorCapabilities`, watch loop, and stdin shortcuts (`packages/core/AGENTS.md`, `packages/core/src/coverage/AGENTS.md`):

- **Exact lockstep & no bypass**: `packages/core/src/core/browser/loader.ts` enforces exact version parity with `@rstest/core`. Route all lifecycle events through `RunnerEventSink` (keyed by payload project name), never self-finalize, touch exit codes, or subscribe to stdin.
- **No host signal listeners**: pin Playwright `handleSIGINT`/`handleSIGTERM`/`handleSIGHUP` to `false` after user options, and run project dev servers in `middlewareMode` so core remains the sole signal owner.
- **Row vs reported identity**: resolve instances only via `resolveBrowserInstances` (`@rstest/core/internal/browser`). Internal wire keys a row by `(projectName, instanceName)` (`browser.instances[].name ?? browserName`); core-facing payloads carry `reportedName` as `project`.
- **Single-source config validation**: declare `RuntimeConfig` browser compatibility in core's `executorCapabilities` rather than duplicating lists in `src/configValidation.ts` (only `coverage` has a bespoke V8/Chromium guard).

## Host security boundary

- **Session token isolation**: `wsToken` gates the headed WebSocket server and `/__open-in-editor`. `@rstest/browser-ui` must strip `wsPort` and `wsToken` before forwarding config to runner iframes.
- **Host-authoritative FS scoping**: every browser-reachable FS path (snapshot RPC, `Locator.setInputFiles`, `/__open-in-editor`) must pass `assertPathWithinRoot` (`src/hostSecurity.ts`). Transport gates overwrite `target.projectName` host-side; resolve `projectRoot` from `target.projectName`, never client `args.projectName`. Keep binary snapshot writes outside `SnapshotRpcMethodArgs`.

## Cross-boundary invariants

- **Headed run identity & settlement** (`src/headedRunRegistry.ts`, `packages/browser-ui/src/core/frames.ts`): `HeadedRunRegistry` alone mints/accepts headed `runId`s on `RunnerEnvelope` (never reaches reporters/blobs). Keep runner URLs identity-free; register any new unreachable-runner path as a settlement obligation and await settlement instead of the timeout-less reload RPC.
- **Browser pool & lease order** (`src/launchPool.ts`): `launchPool` owns all browser processes; headed launches bypass the headless cap. Acquire shared file slots before leases, hold ≤1 lease per worker, and release only after contexts close (except an abandoned evicted teardown).
- **Headless prewarm cleanup**: `createBrowserRuntime` may call `launchPool.prewarm` for non-empty headless keys during `waitForBuilds` (never `configOnly`/headed, within cap, never evicting); the surrounding `catch` must await `launchPool.closeAll()` so build or WS failures never leak processes.
- **Empty watch startup**: watch manifests always emit an include-glob `import.meta.webpackContext` per project, and `planWatchRerun` treats empty → non-empty as a rerun. Defer startup readiness out of `afterDone` via `process.nextTick` so Rspack reattaches its watcher first.
- **Watch `ModuleGraph` invalidation** (`src/watchInvalidation.ts`): call `collectBrowserWatchReachability` synchronously inside `onAfterDevCompile` before any `await` (concurrent `invalidate()` destroys the Rust `CompilationId`), and pin `usedExports: false` and `concatenateModules: false`.
- **Non-blocking rebuilds & Promise folding**: never await a watch cycle inside the dev-compile hook. `createBrowserWatchCoordinator` maps queued targets to core's `onInvalidate` Promise by reference equality — keep intermediate `onInvalidate` forwarders non-`async`.
- **Row-free watch file sets**: watch file sets track `(projectName, testPath)` without `instanceName`, so stale screenshot cleanup sweeps every instance directory of that project.
- **Runner runtime & `isolate: false`** (`src/client/runner.ts`): install `RSTEST_IMPORT_META_GLOBAL_KEY` for native Rspack rewrites; evict only the dispatched test entry (plus setup modules under headless `isolate: false`). Expose `Symbol.for('rstest.browser.beforeTestCleanups')` on `globalThis` so cached adapters (`@rstest/browser-react`) keep per-test cleanup. Proxy all FS access through dispatch namespaces.
- **Real timers in client runtime** (`src/client/`): capture native timers via `setRealTimers()` at startup before waiting on config or running tests.

## Provider & public types

- **Playwright only**: keep the provider closed and `browser.providerOptions` opaque through core; decode Playwright fields only inside `src/providers/playwright/`.
- **Declaration hygiene**: never leak Playwright-owned types from public declarations. Mirror client `declare module '@rstest/core'` augmentations in `client.d.ts` (API Extractor strips them during rollup; verified by `tests/publicTypes.test.ts`).

## Commands

```bash
pnpm --filter @rstest/browser build
pnpm --filter @rstest/browser dev
pnpm rstest packages/browser/tests/launchPool.test.ts
```

Run browser behavioral tests via `e2e/browser-mode/` (see the `testing` skill).
