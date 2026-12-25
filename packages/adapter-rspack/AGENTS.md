# @rstest/adapter-rspack

Converts Rspack config to Rstest config via `withRspackConfig`.

## Commands

```bash
pnpm --filter @rstest/adapter-rspack build
pnpm --filter @rstest/adapter-rspack test
```

## Constraints

- Map Rspack config onto Rstest without reinterpreting option semantics; route shared adapter logic through `@rstest/core/internal/adapter`.
- Keep `SUPPORTS_DERIVED_CACHE_LOCATION` (`src/index.ts`, Rspack ≥ 2.1.8) guarding derived persistent cache locations, and keep test-incompatible plugins (such as `HtmlRspackPlugin`) stripped during conversion.
