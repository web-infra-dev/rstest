# Rstest monorepo

Rstest is a JavaScript/TypeScript testing framework powered by Rspack.

## Always

- **Package manager & strict deps**: use `pnpm` (pinned in `package.json`). Never loosen `minimumReleaseAge`, `strictDepBuilds`, or build-script approvals in `pnpm-workspace.yaml`, or add heavy dependencies without discussion.
- **Rebuild before E2E**: E2E tests and examples consume built `dist/` output, not TypeScript sources. Finish `pnpm build` (or `pnpm --filter <pkg> build`) before running `cd e2e && pnpm test <path>`, and never overlap builds with E2E runs.
- **Lint & typecheck from repo root**: run `pnpm lint`, `pnpm typecheck`, and `pnpm exec rs lint <path>` from the repo root so `rstack.config.mts` paths resolve consistently (`pnpm typecheck` always checks all configured projects).
- **Editor integration (`rstackjs/rstack-editor`)**: drives `@rstest/core/api` (`createRstest`, `listTests`, `run`, `ListedTest`, reporter events) and CLI flags; `.github/workflows/ecosystem-ci.yml` only reports breaks after landing on `main`. Open a matching PR/issue in `rstack-editor` in the same cycle when changing that surface.
- **macOS coverage**: PRs and `main` pushes run CI E2E on Linux and Windows (macOS runs on nightly, `release:` PRs, and manual `fullRun` dispatches). For macOS-sensitive changes (worker IPC, teardown, signals, path aliases, fs watch/case-sensitivity, WebKit, headed browsers), verify locally on macOS or add the `ci:macos` label.
- **ESM-first**: use `.mjs` for runtime loaders, `.ts`/`.mts` for typed utilities, and avoid namespace imports unless required by module shape.

## Before you start

| Before you...                                                                                              | Read                                               |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Plan a feature, bug fix, config/API/CLI change, or assess blast radius                                     | `.agents/skills/development/SKILL.md`              |
| Write or run unit/E2E/browser tests, add fixtures, or derive a validation matrix                           | `.agents/skills/testing/SKILL.md`                  |
| Write or review `.ts` / `.tsx` / `.mts` code                                                               | `.agents/skills/typescript/SKILL.md`               |
| Claim a fix or feature works                                                                               | `.agents/skills/verify/SKILL.md`                   |
| Touch cross-package or cross-process seams (core ↔ browser / browser-ui / pool / coverage / Rspack plugin) | `.agents/guidelines/architecture.md`               |
| Design APIs, config defaults, perf work, or UI/code trade-offs                                             | `.agents/guidelines/design-principles.md`          |
| Edit docs or copy under `website/`                                                                         | `website/AGENTS.md` and `rstack-docs-writer` skill |
| Prepare a `release:` PR or edit `@rstest/core` peer ranges                                                 | `.agents/skills/development/release-policy.md`     |
| Open a PR                                                                                                  | `pr-creator` skill                                 |

Check `package.json` for root scripts (`build`, `test`, `e2e`, `lint`, `lint:static`, `lint:type`, `typecheck`, `format`, `check-unused`, `bench:cpu`, `bench:memory`).
