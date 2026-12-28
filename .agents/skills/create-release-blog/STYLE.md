# Release blog style guidance

Voice, wording, and formatting conventions specific to `create-release-blog` (steps 6–7). For general Chinese prose, terminology, and punctuation rules across `website/`, follow `website/AGENTS.md` ("Chinese prose style").

## Voice and framing

- **Feature-first leads.** Open every highlight section with what shipped: `Rstest X.Y now supports ...` / `Rstest X.Y adds a new ... flag` / `Rstest X.Y has changed the default of X from A to B`. Do **not** open with the user's pain, an abstract benefit, or a narrative bridge between sections.
- **No marketing register.** Skip "we're excited", "happy to announce", "huge thanks", and banner phrases. A factual greeting + bullets is the entire intro.
- **Link, don't restate.** When docs exist for the feature, link to them rather than copying explanations into the blog.
- **Show real code.** A small, runnable snippet beats a paragraph describing it (sourced from PR tests/examples/docs — never invent API shapes).

## Wording and expression (EN)

- **Subject is the product, not the team.** Never use `We added ...`. Use `You can ...` sparingly for user-action sentences.
- **Plain, declarative sentences.** Break up em-dash chains; prefer two short sentences over one sentence with three parenthetical clauses.
- **No informal asides.** No parenthetical jokes, scare-quoted phrases, or `feels slow` / `kind of wasteful`. Stay factual.
- **Lead code blocks with a concrete action verb.** `To enable it, set ...:` / `You can enable it explicitly:` / `Configure as follows:`. Not `Here's an example:` or `Like so:`.
- **Uniform section-closing reference link.** End each highlight section with:
  - `Please refer to [Page name](/path) to learn more.` — full docs page.
  - `... please refer to the [Section name](/path#anchor) section.` — specific section.
  - Avoid `See X for details`, `More at X`, or `Full behavior in X`.
- **Cause-and-effect for opt-outs.** `If you do not need this feature, you can set X to Y to disable it.`
- **Concrete numbers, not vague comparisons.** `About 10× faster` / `from 8 s to 0.1 s`, not `much faster` / `significantly improved`.

## Blog-specific ZH templates

Follow `website/AGENTS.md` ("Chinese prose style") for general Chinese prose, terminology, connectives, voice, and punctuation, and apply these release-blog templates:

- **Subject-led leads**: 「Rstest X.Y 现已支持 ...」/「Rstest X.Y 新增了 ...」/「Rstest X.Y 已将 X 调整为 Y」。Do not start with「当你 X 时」narrative bridges.
- **Uniform section closing**: 「请参考 [Page name](/path) 了解更多。」
- **Code-block intro**: 「要使用 X，将 Y 设置为 Z：」/「可以显式开启：」/「如下：」.
- **Cause-and-effect opt-outs**: 「如果你不需要此功能，可以将 X 设置为 Y 来禁用。」
- **Date line**: `_2026 年 5 月 14 日_` (年/月/日, no leading zero, half-width spaces around numerals).

## Formatting

- **Heading case (EN)**: sentence-style (`## A new threads pool`, not `## A New Threads Pool`), checked via `pnpm exec rs fmt --check` from repo root.
- **Section anchors**: every highlight heading takes an explicit `\{#kebab-case}` anchor shared identically between EN and ZH (short slugs like `#threads-pool`).
- **Code-block titles**: set `title="<path>"` on fences that map to a real file (`rstest.config.ts`, `package.json`).
- **First mention of a non-core package**: use the GitHub-link form `[@rstest/adapter-rslib](https://github.com/web-infra-dev/rstest/tree/main/packages/adapter-rslib)` with no backticks around the npm name.
- **Frontmatter date**: use the user-supplied release date; otherwise leave `TODO: release date` (never the current timestamp).
