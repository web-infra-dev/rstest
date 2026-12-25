# Release image generation

Each release blog needs two images generated together so they share one gradient:

- **banner** — `4096x1152`, no tagline, the in-page `<img>` at the top of the post, referenced by CDN URL (`assets.rspack.rs/rstest/rstest-banner-v<major>-<minor>.png`).
- **og image** — `2400x1260`, optional tagline, the social-share card wired per blog route in `website/rstack.config.mts` (`blog/announcing-<major>-<minor>` → `assets.rspack.rs/rstest/rstest-og-image-v<major>-<minor>.png`).

Both images are committed to [rstackjs/rstack-design-resources](https://github.com/rstackjs/rstack-design-resources) under `rstest/` and served via `assets.rspack.rs`. Always refer to that repo by its GitHub URL.

The templates live here (`scripts/release-image/`) using Satori + `@resvg/resvg-js` (`LAYOUTS.banner` / `LAYOUTS.og`). `randomBackground()` re-rolls the gradient every run (there is no seed flag).

## Workflow

1. Run `cd website && pnpm gen:release-image --version <ver> [--description "<tagline>"] --out-dir <dir>` (re-run until both images look good).
2. Compress both PNGs with `pngquant-bin` (~200 KB → ~40 KB with no visible banding):

   ```bash
   pnpm dlx pngquant-bin --quality=80-95 --speed 1 --strip --output <out>/rstest-banner-v<major>-<minor>.png <in>/rstest-banner-v<major>-<minor>.png
   pnpm dlx pngquant-bin --quality=80-95 --speed 1 --strip --output <out>/rstest-og-image-v<major>-<minor>.png <in>/rstest-og-image-v<major>-<minor>.png
   ```

3. Inspect the compressed banner at full size, then open a PR committing both PNGs to `rstackjs/rstack-design-resources` under `rstest/`.

## Constraints

- Use the committed Space Grotesk `.ttf` fonts under `scripts/release-image/assets/fonts/` (do not depend on font packages like `geist` that pull framework peer deps).
- Render at 2x via `Resvg({ fitTo: { mode: 'zoom', value: 2 } })` for retina sharpness.
- Fetch the Rstest logo from its canonical CDN URL at generation time instead of committing a static copy, and never commit generated release PNGs into this repo.
