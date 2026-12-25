# @rstest/adapter-rslib

Converts Rslib config to Rstest config via `withRslibConfig`.

## Commands

```bash
pnpm --filter @rstest/adapter-rslib build
pnpm --filter @rstest/adapter-rslib test
```

## Constraints

- Map Rslib config onto Rstest without reinterpreting option semantics; route shared adapter logic through `@rstest/core/internal/adapter`.
- **`testEnvironment` Node-first inversion**: Rslib builds Node-first libraries, so only an explicit `web` target maps to `happy-dom` and everything else defaults to `node`. Never "align" this with `resolveTestEnvironmentFromTarget` used by `adapter-rsbuild` and `adapter-rspack`.
