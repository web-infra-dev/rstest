# @rstest/adapter-rsbuild

Converts Rsbuild config to Rstest config via `withRsbuildConfig` and `toRstestConfig`.

## Commands

```bash
pnpm --filter @rstest/adapter-rsbuild build
pnpm --filter @rstest/adapter-rsbuild test
```

## Constraints

- Map Rsbuild config onto Rstest without reinterpreting option semantics; keep the adapter thin.
- Route conversion logic shared across adapters through `@rstest/core/internal/adapter` so `adapter-rsbuild`, `adapter-rslib`, and `adapter-rspack` stay in lockstep.
