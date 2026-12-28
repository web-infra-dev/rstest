# Rstest documentation site

Rspress documentation site (`docs/en/` and `docs/zh/`). For general Rstack writing conventions, use the `rstack-docs-writer` skill; this file owns Rstest-specific constraints only.

## Commands

```bash
pnpm dev                # Start dev server
pnpm build              # Build for production
pnpm preview            # Preview production build
pnpm gen:release-image  # Generate release banner + OG image (see scripts/release-image/README.md)
```

## Site invariants & gotchas

- **Generated `prebuild` file**: `package.json`'s `prebuild` (`pnpm build:agent-install` → `scripts/buildAgentInstall.mjs`) fetches `rstackjs/agent-skills` over the network and overwrites `docs/en/shared/agent-migrate.md` from `agent-migrate.template.md`. Edit the template, never the generated file, and expect offline `pnpm build` to fail at `prebuild`.
- **Homepage figures**: React figure wrappers live in `theme/ui/*.tsx`; the vendored Hairline engine and hairline figures live in `theme/ui/hairline/`. Keep `theme/ui/hairline/kernel.js` byte-for-byte (`rstack.config.mts` ignores `kernel.js` for `rs fmt`, and `cspell.config.cjs` ignores `theme/ui/hairline/**`). Authoring a new figure uses the gitignored `hairline-create` skill (`npx skills experimental_install` from `skills-lock.json`).
- **Release images**: full banner/OG generation and `pngquant-bin` compression steps live in `scripts/release-image/README.md`. Never commit generated release PNGs into this repo.

## Rstest doc rules

- **Bilingual parity & Signature fidelity**: keep `docs/en/` and `docs/zh/` aligned in heading structure, `**Type:**` / `**类型：**` signatures, and `<ApiMeta>` version markers. Verify `**Type:**` / `**类型：**` blocks directly against exported source types (`packages/core/src/types/`, `packages/core/src/api/types.ts`, `packages/adapter-*/src/`, or built `.d.ts`) — never from memory; signatures must stay structurally identical across locales (only comments may differ).
- **Normal user mental model & public surface only**: write current-state docs for a normal user — never document internal-only APIs/contracts, bug fixes, patch-version caveats, obvious default behaviors that should just work, relative comparisons against `0.x`, or internal compiler/bundler details and TS error codes. When a limitation is fixed, silently remove the old caveat; preserve existing checklists and troubleshooting tables unless the underlying behavior changed.
- **Frame intentional constraints directly**: never describe deliberate design choices as "not yet supported" (e.g. synchronous `rs.mock` factories are intentional, not pending work).
- **Human-readable signatures & thin package READMEs**: present curated, readable types and practical examples rather than raw internal generic gymnastics; never write meta disclaimers like "internal type, not exported"; keep package `README.md` files as thin pointers to `website/`.
- **`<ApiMeta>` version markers**: import `import { ApiMeta } from '@components/ApiMeta';` and render `<ApiMeta addedVersion="x.y.z" />` aligned in both locales for newly added APIs or config options. Use the specified target release (including minor/prerelease tags); otherwise default to the owning package's current version with patch incremented by 1.
- **Formatting & punctuation**: keep metadata colons inside bold (`**Type:**` / `**类型：**`), surface matching CLI flags alongside type/default, prefer `T[]` over `Array<T>` (and `A | B | (A | B)[]` over `A | B | Array<A | B>`), omit backticks in npm package links (`[@rstest/browser-react](url)`), and include a GitHub link on first mention of non-core packages.

## Chinese prose style

Applies to all Chinese copy in `website/` (`docs/zh/` guides, API/config docs, release blogs, `i18n.json`, and `theme/` pages):

1. **No literal jargon translations**: never translate English metaphors or terms word-for-word into unnatural Chinese (e.g. avoid 「无头命令行」「活性看门狗」「混淆代理」「棘轮循环」「一等公民」). Express the actual mechanism directly in plain engineering Chinese (e.g. 「非交互式 CLI」「卡死检测」「越权调用」), or keep the English term when standard.
2. **Eliminate translationese & abstract metaphors**: replace Western blog/paper metaphors and padded modifiers (e.g. 「持续策展」「高信号」「甜区」「爆炸半径」「热路径」「胶水」「赋能」「优雅地」) with concrete technical phrasing (e.g. 「持续筛选」「高信息密度」「影响范围」「同步主链路」「适配代码」). Keep established domain terms only in their actual domain (e.g. 「背压」 in flow control; 「快照」「断言」「覆盖率」 in testing).
3. **Keep common English terms & drop redundant expansions**:
   - Keep everyday engineering terms in English with consistent casing (e.g. `CLI`, `API`, `SDK`, `Hook`, `Mock`, `Fixture`, `Runner`, `Pool`, `Worker`, `Watch`, `HMR`, `ESM`, `CJS`, `DOM`, `AST`, `Chunk`, `Bundle`, `Tree-shaking`, `CI`, `Agent`, `Prompt`, `Token`) — never force awkward Chinese equivalents (e.g. 「词元」「键值缓存」).
   - Never append Chinese or English full-name glosses to baseline acronyms (`JSON`, `YAML`, `API`, `SDK`, `HTTP`, `DNS`, `UUID`, `URI`, `TTL`, `CI`, `RPC`, `SSE`, `stdio`, `HTML`, `CSS`, `CLI`, `URL`).
   - For niche/domain acronyms (e.g. `CDP`, `IPC`, `OOM`, `MCP`, `LLM`), add at most a brief Chinese gloss on first mention — never a long English expansion.
4. **Voice & punctuation**: use full-width punctuation (`：，。；（）`) in prose and half-width only inside code. Use the product/feature/option as the subject instead of 「我们」; break sentences with 「。」 instead of chaining 「——」; prefer natural engineering connectives (此时 / 由于 / 对于 / 无需 / 通过 / 透传 / 即). Treat the source locale as finalized during translation rather than rewriting it.
