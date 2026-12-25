# @rstest/browser-react

React component testing utilities (`render`, `renderHook`, `cleanup`, `act`, `configure`) for Rstest browser mode.

## Commands

```bash
pnpm --filter @rstest/browser-react build
pnpm --filter @rstest/browser-react dev
cd e2e && pnpm test browser-mode/browserReact.test.ts
```

## Constraints

- **React 18/19 only**: statically imports `react-dom/client` (React 17 is intentionally unsupported; do not add shims or DOM query utilities — users compose `@testing-library/dom`). Feature-detect version differences as in `src/act.ts` (`React.act ?? React.unstable_act`, since `React.act` stabilized in 18.3.1).
- **Entrypoint split (`src/index.ts`)**: the default entry registers `beforeEach` auto-cleanup and registers the callback on `globalThis[Symbol.for('rstest.browser.beforeTestCleanups')]` so reused pages under `isolate: false` retain per-test cleanup; `@rstest/browser-react/pure` skips both. Keep `beforeEach` (not `afterEach` — rationale commented in `src/index.ts`).
