# @rstest/playwright

Node-side Playwright browser automation fixtures and Playwright-style assertions for Rstest workers.

## Commands

```bash
pnpm --filter @rstest/playwright build
pnpm --filter @rstest/playwright test
```

## Constraints

- **Package isolation**: stay independent of `@rsbuild/core` and Rstest browser mode internals; keep `playwright` as a peer dependency.
- **Serializable setup options (`src/config.ts`)**: generated `data:` URL setup modules must keep options JSON-serializable (use certificate paths rather than raw `Buffer`, and `test.extend` for functions or class instances).
- **Cross-module config bridge (`src/config.ts`)**: `Symbol.for('rstest.playwright.config')` on `globalThis` bridges separate module graphs between generated setup modules and the fixture bundle, cleaned up per file via `registerFileCleanup`.
