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

- **Bilingual parity & gates**: keep `docs/en/` and `docs/zh/` in sync. `pnpm lint` enforces heading sentence-case (`rs fmt`), `**Type:**`/`**类型：**` structural parity, malformed label checks, and `<ApiMeta>` tag parity (`check-doc-types`).
- **Public surface only**: never document internal-only APIs/contracts or leak internal TS compiler error codes into user prose. Preserve existing checklists and troubleshooting tables unless the underlying behavior changed.
- **`<ApiMeta>` version markers**: import `import { ApiMeta } from '@components/ApiMeta';` and render `<ApiMeta addedVersion="x.y.z" />` aligned in both locales for newly added APIs or config options. Match the intended release/prerelease tag (or next patch if unspecified).
- **Formatting & punctuation**: keep metadata colons inside bold (`**Type:**` / `**类型：**`), surface matching CLI flags alongside type/default, prefer `T[]` over `Array<T>` and `A | B | (A | B)[]`, omit backticks in npm package links (`[@rstest/browser-react](url)`), and include a GitHub link on first mention of non-core packages.
- **Chinese docs quality**: use full-width punctuation (`：，。；（）`) in prose, keep technical terms in English, and write natural Chinese engineering prose free of literal AI translations. Treat the source locale as finalized during translation rather than rewriting it.
