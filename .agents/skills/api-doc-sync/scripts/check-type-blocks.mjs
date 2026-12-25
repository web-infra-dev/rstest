#!/usr/bin/env node

// Extract every `**Type:**` / `**类型：**` signature block and `<ApiMeta ... />`
// version badge from the docs pages and check that the English and Chinese
// pages declare structurally identical signatures (only the label and
// translated `//` comments may differ) and matching `<ApiMeta>` tags. This is
// the DETERMINISTIC half of the `api-doc-sync` skill: en/zh parity is a hard
// rule, so it is enforced here rather than left to judgement. The semantic
// "does this signature match the exported type" half is done by the agent with
// `tsc` (see SKILL.md).
//
// Usage:
//   node check-type-blocks.mjs [docsRoot]
//     docsRoot defaults to website/docs. Scans the union of <root>/en and
//     <root>/zh pages (api/, config/, integration/, etc.) so a one-sided edit
//     (a zh-only page, or a `**类型：**` block added where the en page has
//     none) cannot slip past the guard.
//   node check-type-blocks.mjs --json [docsRoot]
//     Emit machine-readable JSON instead of the human report.
//
// Exit code is 1 when any en/zh drift (or malformed label / missing counterpart)
// is found, so the script doubles as a CI/pre-push guard.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { argv, cwd, exit, stdout } from 'node:process';
import { join, relative } from 'node:path';

const args = argv.slice(2);
const asJson = args.includes('--json');
const docsRoot = args.find((a) => !a.startsWith('--')) ?? 'website/docs';

const LABEL_RE = /^\s*(?:-\s*)?\*\*(?:Type:|类型：)\*\*\s*(.*)$/;
const MALFORMED_LABEL_RE = /^\s*(?:-\s*)?\*\*(?:Type|类型)\*\*[:：]/;
const API_META_RE = /<ApiMeta\b([^>]*)\/>/g;

/** Recursively list `.mdx` files under `dir`. */
function listMdx(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listMdx(full));
    } else if (entry.endsWith('.mdx')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Match a CommonMark fenced code opening line (` ``` ` or ` ~~~ `).
 * Per CommonMark §4.5, a backtick fence's info string cannot contain backticks,
 * so a line starting with an inline code span (e.g. ```` ```foo``` ````) is not
 * mistaken for an opening fence.
 */
function matchFenceOpen(line) {
  const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) {
    return null;
  }
  const marker = m[1][0];
  if (marker === '`' && m[2].includes('`')) {
    return null;
  }
  return { marker, len: m[1].length };
}

/** Match a CommonMark closing fence line for an open fence. */
function isFenceClose(line, fence) {
  const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return m !== null && m[1][0] === fence.marker && m[1].length >= fence.len;
}

/** Canonicalize `<ApiMeta ... />` attributes into a sorted attribute string. */
function normalizeApiMetaAttrs(rawAttrs) {
  const tokens = rawAttrs.match(/\w+(?:="[^"]*")?/g) ?? [];
  return tokens.sort().join(' ');
}

/**
 * Parse `**Type:**` blocks, malformed Type labels, and `<ApiMeta ... />` tags
 * from a doc file. Each item is anchored to the nearest preceding heading so
 * en/zh entries can be compared reliably.
 */
function parseDocPage(file) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const blocks = [];
  const malformedLabels = [];
  const apiMetas = [];
  // Count every `**Type:**` label so the caller can assert each one produced a
  // block — a label with no block means a signature form the parser does not
  // recognize, which must fail loudly instead of being silently under-counted.
  let labels = 0;
  let heading = '';
  let activeFence = null;
  let unclosedFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (activeFence !== null) {
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }
    const openFence = matchFenceOpen(line);
    if (openFence !== null) {
      activeFence = openFence;
      continue;
    }

    const headingMatch = /^#{1,6}\s+(.*)$/.exec(line);
    if (headingMatch) {
      heading = headingMatch[1].trim();
      continue;
    }

    for (const match of line.replace(/`[^`]*`/g, '').matchAll(API_META_RE)) {
      apiMetas.push({
        heading,
        attrs: normalizeApiMetaAttrs(match[1]),
      });
    }

    if (MALFORMED_LABEL_RE.test(line)) {
      malformedLabels.push({ line: i + 1, text: line.trim() });
      continue;
    }

    const labelMatch = LABEL_RE.exec(line);
    if (!labelMatch) {
      continue;
    }
    labels++;

    const inline = labelMatch[1].trim();
    if (inline) {
      // Inline form: signature lives in backticks on the same line.
      blocks.push({ heading, signature: stripFence(inline) });
      continue;
    }

    // Label alone on the line: the signature follows as either a fenced code
    // block or a bullet list of overloads. Skip blank lines, then dispatch.
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') {
      j++;
    }
    const typeFence = j < lines.length ? matchFenceOpen(lines[j]) : null;
    if (typeFence !== null) {
      // Fenced form: collect the next fenced code block.
      const body = [];
      j++;
      while (j < lines.length && !isFenceClose(lines[j], typeFence)) {
        body.push(lines[j]);
        j++;
      }
      if (j >= lines.length) {
        unclosedFence = true;
        break;
      }
      blocks.push({ heading, signature: body.join('\n').trim() });
      i = j;
    } else if (j < lines.length && /^\s*-\s/.test(lines[j])) {
      // List form: contiguous `-` bullet overloads.
      const body = [];
      while (j < lines.length && /^\s*-\s/.test(lines[j])) {
        body.push(lines[j].trim());
        j++;
      }
      blocks.push({ heading, signature: body.join('\n') });
      i = j - 1;
    }
  }

  return {
    blocks,
    labels,
    malformedLabels,
    apiMetas,
    unclosedFence: unclosedFence || activeFence !== null,
  };
}

/** Drop surrounding backticks from an inline signature. */
function stripFence(text) {
  const m = /^`([\s\S]*)`$/.exec(text);
  return (m ? m[1] : text).trim();
}

/** Relative `.mdx` paths under `root`; `[]` if the root does not exist. */
function listRel(root) {
  try {
    return listMdx(root).map((f) => relative(root, f));
  } catch {
    return [];
  }
}

/** Parse a page, or return `null` when the file is missing. */
function tryParse(file) {
  try {
    return parseDocPage(file);
  } catch {
    return null;
  }
}

/**
 * Normalize a heading for en/zh comparison. Headings with an explicit Rspress
 * anchor (`\{#some-id}` or `{#some-id}`) carry a locale-invariant identity even
 * when prose is translated. Otherwise headings are API/option names that only
 * legitimately differ in punctuation width and spacing, so fold fullwidth forms
 * via NFKC and drop whitespace before comparing.
 */
function normalizeHeading(heading) {
  const explicitAnchor = /(?:\\)?\{#([^}]+)\}\s*$/.exec(heading);
  if (explicitAnchor) {
    return `#${explicitAnchor[1].trim()}`;
  }
  return heading.normalize('NFKC').replace(/\s+/g, '');
}

/** Exit with a configuration error if `root` is not an existing directory. */
function assertRoot(root) {
  try {
    if (statSync(root).isDirectory()) {
      return;
    }
  } catch {
    // fall through to the error below
  }
  stdout.write(
    `✖ docs root not found: ${relative(cwd(), root) || root}\n` +
      '  Pass the correct docsRoot (defaults to website/docs); run from the repo root.\n',
  );
  exit(1);
}

/**
 * Normalize a signature for en/zh comparison. Inline comments are prose and
 * are legitimately translated (`// default: 1000` vs `// 默认: 1000`), so they
 * are stripped before comparing — only the structural type must be identical.
 */
function normalizeForCompare(signature) {
  return signature
    .replace(/\/\*[\s\S]*?\*\//g, '') // block comments
    .replace(/\/\/[^\n]*/g, '') // line comments
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
    .join('\n');
}

const enRoot = join(docsRoot, 'en');
const zhRoot = join(docsRoot, 'zh');

assertRoot(enRoot);
assertRoot(zhRoot);

const findings = [];
let pagesWithTypes = 0;
let blockCount = 0;
let pagesWithApiMeta = 0;
let apiMetaCount = 0;

const pages = [...new Set([...listRel(enRoot), ...listRel(zhRoot)])].sort();

for (const rel of pages) {
  const enFile = join(enRoot, rel);
  const zhFile = join(zhRoot, rel);

  const en = tryParse(enFile);
  const zh = tryParse(zhFile);

  let hasUnclosedFence = false;
  for (const [loc, parsed] of [
    ['en', en],
    ['zh', zh],
  ]) {
    if (parsed?.unclosedFence) {
      hasUnclosedFence = true;
      findings.push({
        page: rel,
        kind: 'unclosed-fence',
        detail: `${loc}: unclosed fenced code block reached end of file`,
      });
    }
  }
  if (hasUnclosedFence) {
    continue;
  }

  for (const [loc, parsed] of [
    ['en', en],
    ['zh', zh],
  ]) {
    for (const bad of parsed?.malformedLabels ?? []) {
      findings.push({
        page: rel,
        kind: 'malformed-label',
        detail: `${loc}:${bad.line}: colon outside bold ("${bad.text}") — use **Type:** or **类型：**`,
      });
    }
  }

  const hasTypes = (en?.labels ?? 0) > 0 || (zh?.labels ?? 0) > 0;
  const hasApiMeta =
    (en?.apiMetas.length ?? 0) > 0 || (zh?.apiMetas.length ?? 0) > 0;

  if (!hasTypes && !hasApiMeta) {
    continue;
  }

  if (en === null) {
    findings.push({ page: rel, kind: 'missing-en-page', detail: enFile });
    continue;
  }
  if (zh === null) {
    findings.push({ page: rel, kind: 'missing-zh-page', detail: zhFile });
    continue;
  }

  if (hasApiMeta) {
    pagesWithApiMeta++;
    apiMetaCount += en.apiMetas.length;
    if (en.apiMetas.length !== zh.apiMetas.length) {
      findings.push({
        page: rel,
        kind: 'apimeta-count-mismatch',
        detail: `en has ${en.apiMetas.length} <ApiMeta> tag(s), zh has ${zh.apiMetas.length}`,
      });
    } else {
      for (let k = 0; k < en.apiMetas.length; k++) {
        if (en.apiMetas[k].attrs !== zh.apiMetas[k].attrs) {
          findings.push({
            page: rel,
            kind: 'apimeta-mismatch',
            heading: en.apiMetas[k].heading,
            detail: { en: en.apiMetas[k].attrs, zh: zh.apiMetas[k].attrs },
          });
        }
      }
    }
  }

  if (!hasTypes) {
    continue;
  }

  let coverageGap = false;
  for (const [loc, parsed] of [
    ['en', en],
    ['zh', zh],
  ]) {
    if (parsed.blocks.length !== parsed.labels) {
      coverageGap = true;
      findings.push({
        page: rel,
        kind: 'parser-coverage',
        detail: `${loc}: ${parsed.labels} **Type:** label(s) but parsed ${parsed.blocks.length} block(s) — an unrecognized Type block form was dropped`,
      });
    }
  }
  if (coverageGap) {
    continue;
  }

  const enBlocks = en.blocks;
  const zhBlocks = zh.blocks;

  pagesWithTypes++;
  blockCount += enBlocks.length;

  if (enBlocks.length !== zhBlocks.length) {
    findings.push({
      page: rel,
      kind: 'count-mismatch',
      detail: `en has ${enBlocks.length} Type block(s), zh has ${zhBlocks.length}`,
    });
    continue;
  }

  for (let k = 0; k < enBlocks.length; k++) {
    const enBlock = enBlocks[k];
    const zhBlock = zhBlocks[k];
    if (
      normalizeHeading(enBlock.heading) !== normalizeHeading(zhBlock.heading)
    ) {
      findings.push({
        page: rel,
        kind: 'heading-mismatch',
        detail: { en: enBlock.heading, zh: zhBlock.heading },
      });
      continue;
    }
    if (
      normalizeForCompare(enBlock.signature) !==
      normalizeForCompare(zhBlock.signature)
    ) {
      findings.push({
        page: rel,
        kind: 'signature-mismatch',
        heading: enBlock.heading,
        detail: { en: enBlock.signature, zh: zhBlock.signature },
      });
    }
  }
}

if (asJson) {
  stdout.write(
    `${JSON.stringify({ pagesWithTypes, blockCount, pagesWithApiMeta, apiMetaCount, findings }, null, 2)}\n`,
  );
  exit(findings.length > 0 ? 1 : 0);
}

stdout.write(
  `Scanned ${blockCount} **Type:** block(s) across ${pagesWithTypes} page(s) and ${apiMetaCount} <ApiMeta> tag(s) across ${pagesWithApiMeta} page(s) in ${relative(cwd(), docsRoot) || docsRoot}.\n`,
);

if (findings.length === 0) {
  stdout.write('✔ en/zh type signatures and <ApiMeta> tags are in sync.\n');
  exit(0);
}

stdout.write(`\n✖ ${findings.length} en/zh drift issue(s):\n\n`);
for (const f of findings) {
  if (f.kind === 'signature-mismatch') {
    stdout.write(`  [${f.page}] under "${f.heading}":\n`);
    stdout.write(`    en: ${f.detail.en.replace(/\n/g, '\\n')}\n`);
    stdout.write(`    zh: ${f.detail.zh.replace(/\n/g, '\\n')}\n`);
  } else if (f.kind === 'apimeta-mismatch') {
    stdout.write(`  [${f.page}] <ApiMeta> mismatch under "${f.heading}":\n`);
    stdout.write(`    en: <ApiMeta ${f.detail.en} />\n`);
    stdout.write(`    zh: <ApiMeta ${f.detail.zh} />\n`);
  } else if (f.kind === 'heading-mismatch') {
    stdout.write(`  [${f.page}] heading-mismatch:\n`);
    stdout.write(`    en: ${f.detail.en}\n`);
    stdout.write(`    zh: ${f.detail.zh}\n`);
  } else {
    stdout.write(`  [${f.page}] ${f.kind}: ${f.detail}\n`);
  }
}
stdout.write(
  '\n  Update both English and Chinese docs; only comments may differ between locales.\n',
);
exit(1);
