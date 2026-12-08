# @rstest/browser-ui

Prebuilt browser container UI for Rstest's headed browser mode.

## Role and contracts

This package owns transport bridging and UI state projection only — host scheduling and protocol semantics belong to `@rstest/browser` (see `packages/browser/AGENTS.md`).

- **No run adjudication** (`src/core/frames.ts`): the container holds host-minted leases per frame, confers `runId` over the config handshake only to the matching `boot` context, and relays runner messages with the identity the runner stamped. Never derive identity from a frame URL or React state, and never add container-side liveness or staleness bookkeeping — the host's dispatch gate is the sole adjudicator.
- **Token and payload boundaries**: strip `wsPort` and `wsToken` before posting runner config (`RSTEST_CONFIG_MESSAGE_TYPE`) to runner iframes (`src/main.tsx`), and strip `screenshotComparison` payloads into the frame lease map in `src/core/channel.ts` so large base64 images never cross back into runner results.
- **Frame and config stability**: `ViewportFrame` must keep a single DOM tree across viewport modes so switching viewport modes never remounts the runner iframe; `onHostConfigUpdate` (`src/hooks/useRpc.ts`) mutates `window.__RSTEST_BROWSER_OPTIONS__` in place because `BrowserRunner` and iframe `onLoad` hold it by reference; file-set version guards (`lastAppliedVersion`) stay connection-scoped so host restarts can resync.
- **Single tree-key grammar**: `src/core/treeNodeKey.ts` is the sole owner of Ant Design Tree node keys — never re-encode them elsewhere (the byte-for-byte producer/enumerator contract is documented in its header).

## UI conventions

- Treat `data-testid` and `data-test-*` attributes as headed E2E contract — keep them stable on interactive surfaces and tree/frame elements.
- Do not introduce additional UI or icon libraries without discussion (use Ant Design, Lucide React, and Tailwind).
- Customize Ant Design via `ConfigProvider` seed tokens; avoid `!important` (including Tailwind `!`) and Ant Design `Typography` (use semantic HTML with Tailwind).

## Commands

```bash
pnpm --filter @rstest/browser-ui dev
pnpm --filter @rstest/browser-ui build
pnpm rstest packages/browser-ui/src/core/frames.test.ts   # Single unit test from repo root
```

Headless browser runs do not load this package — verify behavioral changes with a headed E2E run (`RSTEST_E2E_RUN_HEADED=true`, see the `testing` skill).
