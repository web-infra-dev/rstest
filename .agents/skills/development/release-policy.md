# Release policy

## Peer dependencies

- **Separate release trains from core compatibility**: packages compatible across core releases must declare an explicit peer range starting at the oldest supported `@rstest/core` version.
- **Temporary workspace ranges**: use `workspace:^` only temporarily when a package starts consuming an unreleased core capability; lockstep packages (such as `@rstest/browser`) must keep `workspace:*`.
- **In every `release:` PR**:
  - Replace temporary `workspace:^` markers with the actual release range and confirm every `@rstest/core` peer range accepts the new core version.
  - Review peer ranges at major `@rstest/core` boundaries.
  - Never raise a package's lower bound when compatibility did not change, and never widen an exact lockstep peer.

## Release PR body

- **Use organized GitHub release notes directly**: write the `release:` PR body in the organized GitHub release notes format (`## What's Changed` grouped by Conventional Commit category, `## New Contributors`, and `**Full Changelog**`) instead of `.github/PULL_REQUEST_TEMPLATE.md` (`## Motivation` / `## Changes`, bumped-package lists, or peer-dependency audit prose).
- **Generate and format**:

  ```bash
  gh api repos/web-infra-dev/rstest/releases/generate-notes \
    -f tag_name=v<next> \
    -f previous_tag_name=v<prev> \
    -f target_commitish=main \
    --jq '.body' \
    | node .agents/skills/create-draft-release-notes/scripts/create-draft-release-notes.mjs
  ```

- **Preserve generated notes**: keep the formatted output verbatim per the `create-draft-release-notes` skill (only drop a stale release PR bullet for `v<prev>` or earlier if one appears).
