# Rstest documentation site

This is the documentation website for Rstest, built with [Rspress](https://rspress.rs). English docs live under `docs/en/`, Chinese under `docs/zh/`; the two trees must stay in sync (see "Bilingual maintenance").

## Commands

```bash
pnpm dev      # Start dev server
pnpm build    # Build for production
pnpm preview  # Preview production build
pnpm gen:release-image  # Generate a release's banner + og image (see below)
```

## Homepage figures

The homepage illustrations live in `theme/ui/hairline/` on a vendored Hairline engine. Edit existing figures in place; the engine stays byte-for-byte, and `rs fmt` and cspell are configured to leave it alone.

Drawing a new figure needs the authoring skill. It is gitignored, so install it once per clone:

```bash
npx skills add lucasmarkes/hairline --skill hairline-create -y -a claude-code
```

`npx skills experimental_install` restores every skill listed in `skills-lock.json`.

## Release image generation

Each release blog needs **two** images, generated together so they share one gradient:

- **banner** — `4096x1152`, no tagline, the in-page `<img>` at the top of the post, referenced by its CDN URL (`assets.rspack.rs/rstest/rstest-banner-v<major>-<minor>.png`).
- **og image** — `2400x1260`, optional tagline, the social-share card. `rstack.config.mts` wires `og:image` per blog route: `blog/announcing-<major>-<minor>` → `assets.rspack.rs/rstest/rstest-og-image-v<major>-<minor>.png`.

Both images are committed to [rstackjs/rstack-design-resources](https://github.com/rstackjs/rstack-design-resources) under `rstest/` and served by the `assets.rspack.rs` CDN. Always refer to that repo by its GitHub URL — collaborators keep local clones at different paths.

The templates live **in this repo** under `scripts/release-image/` ([satori](https://github.com/vercel/satori) + [satori-html](https://github.com/natemoo-re/satori-html) rendered by [@resvg/resvg-js](https://github.com/yisibl/resvg-js)); design-resources stays a passive PNG store. Both layouts are driven by the `LAYOUTS.banner` / `LAYOUTS.og` presets, and `randomBackground()` re-rolls the gradient every run — there is no seed flag, re-running is the only way to get a different background.

### Release workflow

1. Run `pnpm gen:release-image --version <ver> [--description "<tagline>"] --out-dir <dir>` from `website/`. The gradient is randomized every run — re-run until both images look good. The og tagline is optional; recent releases ship the og card without one.
2. Compress both PNGs with `pngquant` — the raw resvg output is ~200 KB and palette quantization (24-bit → 8-bit indexed color, the same technique [TinyPNG](https://tinypng.com) describes) drops it to ~1/5 the size with no visible loss. No local install is needed; run it through the `pngquant-bin` wrapper:

   ```bash
   pnpm dlx pngquant-bin --quality=80-95 --speed 1 --strip --output <out>/rstest-banner-v<major>-<minor>.png <in>/rstest-banner-v<major>-<minor>.png
   pnpm dlx pngquant-bin --quality=80-95 --speed 1 --strip --output <out>/rstest-og-image-v<major>-<minor>.png <in>/rstest-og-image-v<major>-<minor>.png
   ```

   `--quality=80-95` keeps gradients free of visible banding; `--speed 1` picks the slowest, highest-quality mode; `--strip` drops metadata. Check the compressed banner once at full size before committing.

3. Commit both images to the design-resources repo under `rstest/` and open a PR — that repo is the only place release images are stored (the generation `--out-dir` is just a local staging spot). After CDN deploy they are reachable at `assets.rspack.rs/rstest/rstest-{banner,og-image}-v<major>-<minor>.png`.

### Do

- Use Space Grotesk (committed under `scripts/release-image/assets/fonts/` with SIL OFL license)
- Render at 2x via `Resvg({ fitTo: { mode: 'zoom', value: 2 } })` so the PNG stays crisp on retina displays
- Fetch the logo from the canonical CDN URL at generation time, not from a committed copy

### Don't

- Don't depend on packages like `geist` that pull in framework peer deps (`next>=13.2`); commit raw `.ttf` files directly instead
- Don't commit release images (banner or og) into this repo; they belong in design-resources
- Don't bake the logo into a static asset; always fetch the SVG so logo updates propagate automatically

## Writing style guidelines

### User perspective first

- Every step should explain **what effect it produces**, not just what to do
- Users care about **input → output** and **impact on their project**
- Don't write mechanical step-by-step instructions without context

### Explain tool positioning

- When introducing a new tool/package, first explain:
  - What it is
  - What it can do
  - Why users need it
- Don't just tell users to install something without explaining its purpose
- **When installing multiple packages**, explain each one's role separately — don't assume users know what each package does

### Sniff, don't hardcode

- When describing automated behavior (like `rstest init`), emphasize that values are **detected/sniffed** (e.g., test directory, framework, language)
- Don't write as if values are hardcoded

### Show real output

- Use actual command output as examples
- Let users know what they will see when running commands

### Be concise, not redundant

- Don't list specific generated filenames; say "boilerplate code" instead
- Don't show multiple similar examples (e.g., both native DOM API and Testing Library versions)
- Don't enumerate every detail in dependency lists

### Format conventions

- **Heading case**: Use [sentence-style capitalization](https://learn.microsoft.com/en-us/style-guide/text-formatting/using-type/use-sentence-style-capitalization) for all headings — only capitalize the first word and proper nouns (e.g., `## With factory function` not `## With Factory Function`). Run `pnpm exec rs fmt --check` from the repository root to check.
- npm package names as links: no backticks (e.g., `[@rstest/browser-react](url)` not `[\`@rstest/browser-react\`](url)`)
- First mention of a new package: include GitHub link
- Keep technical terms in English (e.g., Context, Hook, Provider, CI)
- For TypeScript API signatures in docs, prefer `T[]` over `Array<T>`. For unions that allow either a single value or an array, prefer `A | B | (A | B)[]` over `A | B | Array<A | B>`.
- **Signature fidelity**: Verify hand-written `**Type:**` / `**类型：**` blocks directly against exported source types (`packages/core/src/types/`, `packages/core/src/api/types.ts`, `packages/adapter-*/src/`, or built `.d.ts`) — never write or judge signatures from memory. Keep signatures structurally identical across `docs/en/` and `docs/zh/` (only comments may differ).
- **Version markers**: For newly added APIs or config options, import `ApiMeta` from `@components/ApiMeta` and render `<ApiMeta addedVersion="x.y.z" />` near that section. Use the specified target release (including minor releases like `0.12.0`); otherwise default to the owning package's current version with its patch incremented by 1 (e.g. `0.10.6` → `0.10.7`).
- If a config option has a corresponding CLI flag, surface it alongside type and default in both EN and ZH, matching the style of neighboring config pages.
- **Punctuation by language**: In `docs/zh/`, use full-width punctuation (`：，。；（）`) for Chinese prose — including the `**类型：**` / `**默认值：**` / `**CLI：**` metadata lines and `**标签**：` bullet lead-ins. Keep half-width only inside code and inline code. In `docs/en/`, use half-width punctuation only. In both languages, keep the metadata colon inside the bold (`**Type:**` / `**类型：**`, not `**Type**:`).

### Logical grouping

- Merge related content (e.g., "sniff project info" + "generate boilerplate")
- Order by cause-and-effect, not arbitrary numbering

## Bilingual maintenance

- Keep `docs/en/` and `docs/zh/` aligned in heading structure, `**Type:**` / `**类型：**` signatures, and `<ApiMeta>` version markers
- Technical terms should remain in English in Chinese docs
- **Translation principle**: When translating between languages, treat the source document as finalized. The target document should faithfully follow the source's content and structure — do not rewrite or "optimize" during translation.
