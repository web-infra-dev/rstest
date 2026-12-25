# @rstest/coverage-v8

V8 coverage provider for Rstest. Cross-package pipeline contracts (worker collection, browser V8 ranges, deferred finalization, and coupling points shared with core and `@rstest/coverage-istanbul`) live in `packages/core/src/coverage/AGENTS.md`.

## Commands

```bash
pnpm --filter @rstest/coverage-v8 build
pnpm --filter @rstest/coverage-v8 dev
```

## Constraints

- **Entrypoint contract**: export `{ pluginCoverage, CoverageProvider }` — destructured under those exact names by core's `loadCoverageProvider`.
- **Build plugin (`src/plugin.ts`)**: `pluginCoverage` sets `splitChunks.maxSize = 512 * 1024` (`chunks: 'all'`) and caches per-environment SWC transform options in module-level `transformCoverageFns` cleared on `api.onExit`. Keep the fallback SWC transform resolved through `@rstest/core/package.json` (`createRequire`) so it reuses core's matching native Rspack.
- **Persistent inspector session (`src/provider.ts`)**: one module-level `workerSession` (`inspector.Session`) lives for the whole worker lifetime. Never stop precise coverage, disable the profiler, or disconnect per file — doing so degrades already-compiled modules in the isolate to function-only counts.
- **AST conversion & one-shot payloads**: host-side range conversion uses `@swc-next/parser` and `@swc-next/walker` (`src/v8AstConverter.ts`). `collect`/`collectRaw` are one-shot per `init`, and raw payload resolution mutates payloads destructively to cap peak memory.
