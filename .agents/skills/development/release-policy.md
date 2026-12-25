# Release peer-dependency policy

This document is canonical for `@rstest/core` peer-range and `release:` PR policy. Root `AGENTS.md` owns the pointer to this file.

- **Separate release trains from core compatibility**: packages compatible across core releases must declare an explicit peer range starting at the oldest supported `@rstest/core` version.
- **Temporary workspace ranges**: use a ranged workspace marker (`workspace:^`) only temporarily when a package begins consuming an unreleased core capability. Packages that require an exact lockstep core version (such as `@rstest/browser`) must keep `workspace:*`.
- **In every `release:` PR**:
  - Replace temporary ranged workspace peer markers with the actual release range.
  - Confirm every `@rstest/core` peer range accepts the new core version.
  - Review ranges at potentially breaking core boundaries (each minor on `0.x`, each major from `1.x` onward).
  - Never raise a package's lower bound when its core compatibility did not change, and never widen an exact lockstep peer.
