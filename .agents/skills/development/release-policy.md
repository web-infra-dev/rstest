# Release peer-dependency policy

- **Separate release trains from core compatibility**: packages compatible across core releases must declare an explicit peer range starting at the oldest supported `@rstest/core` version.
- **Temporary workspace ranges**: use `workspace:^` only temporarily when a package starts consuming an unreleased core capability; lockstep packages (such as `@rstest/browser`) must keep `workspace:*`.
- **In every `release:` PR**:
  - Replace temporary `workspace:^` markers with the actual release range and confirm every `@rstest/core` peer range accepts the new core version.
  - Review peer ranges at major `@rstest/core` boundaries.
  - Never raise a package's lower bound when compatibility did not change, and never widen an exact lockstep peer.
