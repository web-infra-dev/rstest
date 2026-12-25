# Rstest monorepo

Rstest is a JavaScript/TypeScript testing framework powered by Rspack.

## Always

- **Package manager & strict deps**: use `pnpm` (pinned in `package.json`). Never loosen `minimumReleaseAge`, `strictDepBuilds`, or build-script approvals in `pnpm-workspace.yaml`, or add heavy dependencies without discussion.
- **Rebuild before E2E**: E2E tests and examples consume built `dist/` output, not TypeScript sources. Finish `pnpm build` (or `pnpm --filter <pkg> build`) before running `cd e2e && pnpm test <path>`, and never overlap builds with E2E runs.
- **Lint & typecheck from repo root**: run `pnpm lint`, `pnpm typecheck`, and `pnpm exec rs lint <path>` from the repo root so `rstack.config.mts` paths resolve consistently (`pnpm typecheck` always checks all configured projects).
- **Minimal, non-distorting tests**: never extract helpers, add hooks/exports, or complicate production code solely to write unit tests. When E2E/integration already proves the contract, do not stack redundant source-coupled unit tests.
- **Editor integration (`rstackjs/rstack-editor`)**: drives `@rstest/core/api` (`createRstest`, `listTests`, `run`, `ListedTest`, reporter events) and CLI flags; `.github/workflows/ecosystem-ci.yml` only reports breaks after landing on `main`. Open a matching PR/issue in `rstack-editor` in the same cycle when changing that surface.
- **macOS coverage**: PRs and `main` pushes run CI E2E on Linux and Windows (macOS runs on nightly, `release:` PRs, and manual `fullRun` dispatches). For macOS-sensitive changes (worker IPC, teardown, signals, path aliases, fs watch/case-sensitivity, WebKit, headed browsers), verify locally on macOS or add the `ci:macos` label.
- **ESM-first**: use `.mjs` for runtime loaders, `.ts`/`.mts` for typed utilities, and avoid namespace imports unless required by module shape.
- **Harness altitude rule**: keep `AGENTS.md` files to cross-boundary data flow, invariants, coupling points, and gotchas that code cannot express — no file inventories, no `file:line` anchors, and delete unverifiable claims. Validate with `pnpm check-harness-docs`.

## Before you start

| Before you...                                                             | Read                                               |
| ------------------------------------------------------------------------- | -------------------------------------------------- |
| Plan a feature, bug fix, config/API/CLI change, or assess blast radius    | `.agents/skills/development/SKILL.md`              |
| Run unit/E2E/browser tests, write fixtures, or derive a validation matrix | `.agents/skills/testing/SKILL.md`                  |
| Write or review `.ts` / `.tsx` / `.mts` code                              | `.agents/skills/typescript/SKILL.md`               |
| Claim a fix or feature works                                              | `.agents/skills/verify/SKILL.md`                   |
| Change public types or edit `**Type:**` / `**类型：**` doc blocks         | `.agents/skills/api-doc-sync/SKILL.md`             |
| Edit docs under `website/docs/`                                           | `website/AGENTS.md` and `rstack-docs-writer` skill |
| Prepare a `release:` PR or edit `@rstest/core` peer ranges                | `.agents/skills/development/release-policy.md`     |
| Open a PR                                                                 | `pr-creator` skill                                 |

Check `package.json` for root scripts (`build`, `test`, `e2e`, `lint`, `lint:static`, `lint:type`, `format`, `check-unused`, `bench:cpu`, `bench:memory`).

## Package docs

Read the owning package's `AGENTS.md` before editing it:

- `packages/core/AGENTS.md` (`@rstest/core`; nested seams: `packages/core/src/pool/AGENTS.md`, `packages/core/src/coverage/AGENTS.md`)
- `packages/browser/AGENTS.md` (`@rstest/browser`)
- `packages/browser-ui/AGENTS.md` (`@rstest/browser-ui`)
- `packages/browser-react/AGENTS.md` (`@rstest/browser-react`)
- `packages/playwright/AGENTS.md` (`@rstest/playwright`)
- `packages/coverage-istanbul/AGENTS.md` (`@rstest/coverage-istanbul`)
- `packages/coverage-v8/AGENTS.md` (`@rstest/coverage-v8`)
- `packages/adapter-rsbuild/AGENTS.md` (`@rstest/adapter-rsbuild`)
- `packages/adapter-rslib/AGENTS.md` (`@rstest/adapter-rslib`)
- `packages/adapter-rspack/AGENTS.md` (`@rstest/adapter-rspack`)
- `website/AGENTS.md` (Rspress docs site)
