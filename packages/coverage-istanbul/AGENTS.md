# @rstest/coverage-istanbul

Istanbul coverage provider for Rstest. Cross-package pipeline contracts (exports, data flow, and coupling points shared with core and `@rstest/coverage-v8`) live in `packages/core/src/coverage/AGENTS.md`.

## Commands

```bash
pnpm --filter @rstest/coverage-istanbul build
pnpm --filter @rstest/coverage-istanbul dev
```

## Constraints

- **Structure registry (`src/provider.ts`)**: only full payloads populate the cycle map's `(path, hash)` registry. Keep the registry append-only so identities snapshotted at task send stay restorable at fold time; never overwrite registered maps or pass them to mutating callers. Duplicate full payloads or stale known lists are benign.
- **Native unions & hashes**: restore packed maps from the registry, not the live accumulator, and keep dropping the live hash in `createFastCoverageMap` after native unions (which renumber counter keys).
- **Raw transport & format**: keep `collect` working when a caller bypasses the raw protocol (this provider omits `resolveRawCoverage`), preserve standard Istanbul coverage data shapes, and discuss before adding new report formats.
