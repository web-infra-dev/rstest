#!/usr/bin/env node

// Extract every `**Type:**` / `**类型：**` signature block and `@rstest/*`
// import from the docs pages:
//   - Default mode (no build required): checks en/zh structural parity for all
//     `**Type:**` blocks across `website/docs/{en,zh}` and for `@rstest/*`
//     imports across `api/**` (including `types.mdx`, which has no `**Type:**`
//     blocks).
//   - `--verify-exports` mode (requires built `packages/*/dist`): compiles all
//     `@rstest/*` imports across live docs (excluding historical `blog/**`)
//     against built workspace packages with `tsc --noEmit` to catch removed,
//     renamed, or type-vs-value mismatched exports even when en and zh drift
//     together.
//
// Usage:
//   node check-type-blocks.mjs [docsRoot]
//   node check-type-blocks.mjs --json [docsRoot]
//   node check-type-blocks.mjs --verify-exports [--json] [docsRoot]
//
// Exit code is 1 when any mismatch or invalid export is found.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { argv, cwd, execPath, exit, stdout } from 'node:process';

const args = argv.slice(2);
const asJson = args.includes('--json');
const verifyExports = args.includes('--verify-exports');
const docsRoot = args.find((a) => !a.startsWith('--')) ?? 'website/docs';

const LABEL_RE = /^\s*(?:-\s*)?\*\*(?:Type:|类型：)\*\*\s*(.*)$/;
const CODE_LANG_RE = /^(?:[cm]?[jt]sx?|typescript|javascript)$/i;
const NAMED_IMPORT_RE =
  /^\s*import\s+(type\s+)?\{([^}]+)\}\s+from\s+['"](@rstest\/[^'"]+)['"]\s*;?/gm;
const SIDE_EFFECT_IMPORT_RE = /^\s*import\s+['"](@rstest\/[^'"]+)['"]\s*;?/gm;
const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;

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
  const lang = m[2].trim().split(/\s+/)[0] ?? '';
  return { marker, len: m[1].length, lang };
}

/** Match a CommonMark closing fence line for an open fence. */
function isFenceClose(line, fence) {
  const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return m !== null && m[1][0] === fence.marker && m[1].length >= fence.len;
}

/** Extract `@rstest/*` imports from a fenced TS/JS code block. */
function extractRstestImports(code) {
  const imports = [];
  for (const m of code.matchAll(NAMED_IMPORT_RE)) {
    const blockIsType = Boolean(m[1]);
    const spec = m[3];
    const body = m[2]
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    for (const raw of body.split(',')) {
      const trimmed = raw.trim();
      if (!trimmed) {
        continue;
      }
      const itemIsType = blockIsType || /^type\s+/.test(trimmed);
      const name = trimmed
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/)[0]
        .trim();
      if (!IDENTIFIER_RE.test(name)) {
        continue;
      }
      imports.push({ spec, kind: itemIsType ? 'type' : 'value', name });
    }
  }
  for (const m of code.matchAll(SIDE_EFFECT_IMPORT_RE)) {
    imports.push({ spec: m[1], kind: 'side-effect', name: '*' });
  }
  return imports;
}

/**
 * Parse `**Type:**` blocks and `@rstest/*` code-fence imports from a doc file.
 * Each block is anchored to the nearest preceding heading so en/zh entries can
 * be compared position-free. Supports bulleted (`- **Type:**`) and standalone
 * (`**Type:**`) labels in inline (`**Type:** \`...\``), fenced (`**Type:**`
 * followed by a code fence), and list (`**Type:**` followed by `-` bullet
 * overloads) forms.
 */
function parseTypeBlocks(file) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const blocks = [];
  const imports = [];
  // Count every `**Type:**` label so the caller can assert each one produced a
  // block — a label with no block means a signature form the parser does not
  // recognize, which must fail loudly instead of being silently under-counted.
  let labels = 0;
  let heading = '';
  let activeFence = null;
  let fenceLines = [];
  let unclosedFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (activeFence !== null) {
      if (isFenceClose(line, activeFence)) {
        if (CODE_LANG_RE.test(activeFence.lang)) {
          imports.push(...extractRstestImports(fenceLines.join('\n')));
        }
        activeFence = null;
        fenceLines = [];
      } else {
        fenceLines.push(line);
      }
      continue;
    }
    const openFence = matchFenceOpen(line);
    if (openFence !== null) {
      activeFence = openFence;
      fenceLines = [];
      continue;
    }

    const headingMatch = /^#{1,6}\s+(.*)$/.exec(line);
    if (headingMatch) {
      heading = headingMatch[1].trim();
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
      // List form: contiguous `-` bullet overloads, e.g.
      //   - **Type:**
      //     - `(a: string) => void`
      //     - `(a: string, b: number) => void`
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
    imports,
    labels,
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

/** Parse a page; returns `{ blocks, labels }`, or `null` when the file is missing. */
function tryParse(file) {
  try {
    return parseTypeBlocks(file);
  } catch {
    return null;
  }
}

/**
 * Normalize a heading for en/zh comparison. Headings with an explicit Rspress
 * anchor (`\{#some-id}` or `{#some-id}`) carry a locale-invariant identity even
 * when prose is translated. Otherwise headings are API/option names that only
 * legitimately differ in punctuation width and spacing
 * (`expect.element (Browser Mode)` vs `expect.element（Browser Mode）`), so fold
 * fullwidth forms via NFKC and drop whitespace before comparing.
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

function formatImportKey({ spec, kind, name }) {
  return kind === 'side-effect'
    ? `${spec} (side-effect)`
    : `${spec} (${kind}) ${name}`;
}

function getPackageName(spec) {
  return spec.startsWith('@')
    ? spec.split('/').slice(0, 2).join('/')
    : spec.split('/')[0];
}

function runVerifyExports() {
  const repoRoot = cwd();
  const tscBin = resolve(repoRoot, 'node_modules/typescript/bin/tsc');
  const packagesDir = resolve(repoRoot, 'packages');

  const workspacePackages = new Map();
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const pkgDir = join(packagesDir, entry.name);
    const pkgJsonPath = join(pkgDir, 'package.json');
    if (!existsSync(pkgJsonPath)) {
      continue;
    }
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    if (!pkg.private && pkg.name) {
      workspacePackages.set(pkg.name, pkgDir);
    }
  }

  // Collect every `@rstest/*` import from live en/zh docs (skip historical blog posts).
  const byKey = new Map();
  for (const loc of ['en', 'zh']) {
    const locRoot = join(docsRoot, loc);
    for (const rel of listRel(locRoot).sort()) {
      const normalizedRel = rel.replace(/\\/g, '/');
      if (normalizedRel.startsWith('blog/')) {
        continue;
      }
      const fullPath = join(locRoot, rel);
      const parsed = parseTypeBlocks(fullPath);
      const displayPath = relative(repoRoot, fullPath).replace(/\\/g, '/');
      for (const imp of parsed.imports) {
        const key = `${imp.spec}\0${imp.kind}\0${imp.name}`;
        let entry = byKey.get(key);
        if (!entry) {
          entry = { ...imp, files: new Set() };
          byKey.set(key, entry);
        }
        entry.files.add(displayPath);
      }
    }
  }

  const missingDist = [];
  for (const entry of byKey.values()) {
    const pkgName = getPackageName(entry.spec);
    const pkgDir = workspacePackages.get(pkgName);
    if (pkgDir && !existsSync(join(pkgDir, 'dist'))) {
      missingDist.push(pkgName);
    }
  }
  if (missingDist.length > 0) {
    const uniqueMissing = [...new Set(missingDist)].sort();
    stdout.write(
      `✖ Missing built dist/ for: ${uniqueMissing.join(', ')}\n` +
        '  Run `pnpm run build` before `--verify-exports`.\n',
    );
    exit(1);
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'rstest-doc-exports-'));
  try {
    for (const [pkgName, pkgDir] of workspacePackages) {
      const dest = join(tmpDir, 'node_modules', pkgName);
      mkdirSync(dirname(dest), { recursive: true });
      symlinkSync(pkgDir, dest, 'junction');
    }

    const entries = [...byKey.values()].sort((a, b) =>
      `${a.spec}\0${a.kind}\0${a.name}`.localeCompare(
        `${b.spec}\0${b.kind}\0${b.name}`,
      ),
    );
    const probeLines = entries.map((entry, idx) => {
      if (entry.kind === 'side-effect') {
        return `import '${entry.spec}';`;
      }
      return entry.kind === 'type'
        ? `export type { ${entry.name} as _e${idx} } from '${entry.spec}';`
        : `export { ${entry.name} as _e${idx} } from '${entry.spec}';`;
    });

    writeFileSync(
      join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'rstest-doc-exports-probe', type: 'module' }),
    );
    writeFileSync(join(tmpDir, 'probe.ts'), `${probeLines.join('\n')}\n`);
    writeFileSync(
      join(tmpDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          verbatimModuleSyntax: true,
        },
        include: ['probe.ts'],
      }),
    );

    const result = spawnSync(
      execPath,
      [tscBin, '--project', join(tmpDir, 'tsconfig.json')],
      { encoding: 'utf8' },
    );

    const exportFindings = [];
    if (result.status !== 0) {
      const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
      const diagRe = /probe\.ts\((\d+),\d+\):\s*error\s+(TS\d+):\s*(.+)/g;
      for (const m of output.matchAll(diagRe)) {
        const entry = entries[Number(m[1]) - 1];
        exportFindings.push({
          code: m[2],
          message: m[3].trim(),
          import: entry ? formatImportKey(entry) : `line ${m[1]}`,
          files: entry ? [...entry.files].sort() : [],
        });
      }
      if (exportFindings.length === 0) {
        exportFindings.push({
          code: 'TSC',
          message: output || `tsc exited with code ${result.status}`,
          import: 'probe.ts',
          files: [],
        });
      }
    }

    if (asJson) {
      stdout.write(
        `${JSON.stringify(
          { checkedImports: entries.length, findings: exportFindings },
          null,
          2,
        )}\n`,
      );
      exit(exportFindings.length > 0 ? 1 : 0);
    }

    stdout.write(
      `Verified ${entries.length} distinct @rstest/* doc import(s) against built packages.\n`,
    );

    if (exportFindings.length === 0) {
      stdout.write('✔ All documented @rstest/* imports resolve cleanly.\n');
      exit(0);
    }

    stdout.write(
      `\n✖ ${exportFindings.length} invalid @rstest/* doc import(s):\n\n`,
    );
    for (const f of exportFindings) {
      stdout.write(`  [${f.code}] ${f.import}\n`);
      stdout.write(`    ${f.message}\n`);
      if (f.files.length > 0) {
        stdout.write(`    referenced in: ${f.files.join(', ')}\n`);
      }
    }
    exit(1);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const enRoot = join(docsRoot, 'en');
const zhRoot = join(docsRoot, 'zh');

// A missing root means a bad docsRoot or wrong cwd — fail loudly rather than
// scanning an empty union and reporting a vacuous "in sync" that disables the
// gate it advertises.
assertRoot(enRoot);
assertRoot(zhRoot);

if (verifyExports) {
  runVerifyExports();
}

const findings = [];
let pagesWithTypes = 0;
let blockCount = 0;
let apiPagesWithImports = 0;

// Iterate the union of en/zh relative paths: anchoring on en alone would let a
// zh-only page, or a zh block added where the en page has none, slip past.
const pages = [...new Set([...listRel(enRoot), ...listRel(zhRoot)])].sort();

for (const rel of pages) {
  const enFile = join(enRoot, rel);
  const zhFile = join(zhRoot, rel);

  const en = tryParse(enFile);
  const zh = tryParse(zhFile);

  // Check unclosed fences before the zero-label early exit so an unclosed fence
  // cannot silently swallow every `**Type:**` label in the rest of the file.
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

  const isApiPage = rel.replace(/\\/g, '/').startsWith('api/');
  const enApiImports = isApiPage
    ? [...new Set((en?.imports ?? []).map(formatImportKey))].sort()
    : [];
  const zhApiImports = isApiPage
    ? [...new Set((zh?.imports ?? []).map(formatImportKey))].sort()
    : [];
  const hasApiImports = enApiImports.length > 0 || zhApiImports.length > 0;
  const hasTypeLabels = (en?.labels ?? 0) > 0 || (zh?.labels ?? 0) > 0;

  // No Type labels and no API imports on either side → nothing to compare.
  if (!hasTypeLabels && !hasApiImports) {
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

  if (hasApiImports) {
    apiPagesWithImports++;
    const enSet = new Set(enApiImports);
    const zhSet = new Set(zhApiImports);
    const enOnly = enApiImports.filter((item) => !zhSet.has(item));
    const zhOnly = zhApiImports.filter((item) => !enSet.has(item));
    if (enOnly.length > 0 || zhOnly.length > 0) {
      findings.push({
        page: rel,
        kind: 'api-imports-mismatch',
        detail: { enOnly, zhOnly },
      });
    }
  }

  if (!hasTypeLabels) {
    continue;
  }

  // Coverage self-check: every `**Type:**` label must have produced a block. A
  // shortfall means a signature form the parser does not recognize was silently
  // dropped — fail loudly and skip the (now unreliable) comparison for this page.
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
    const en = enBlocks[k];
    const zh = zhBlocks[k];
    if (normalizeHeading(en.heading) !== normalizeHeading(zh.heading)) {
      // Blocks are paired by position; divergent headings mean a block moved or
      // a section was renamed on one side, so the locales no longer document the
      // same APIs even when the signatures still line up.
      findings.push({
        page: rel,
        kind: 'heading-mismatch',
        detail: { en: en.heading, zh: zh.heading },
      });
      continue;
    }
    if (
      normalizeForCompare(en.signature) !== normalizeForCompare(zh.signature)
    ) {
      findings.push({
        page: rel,
        kind: 'signature-mismatch',
        heading: en.heading,
        detail: { en: en.signature, zh: zh.signature },
      });
    }
  }
}

if (asJson) {
  stdout.write(
    `${JSON.stringify({ pagesWithTypes, blockCount, apiPagesWithImports, findings }, null, 2)}\n`,
  );
  exit(findings.length > 0 ? 1 : 0);
}

stdout.write(
  `Scanned ${blockCount} **Type:** block(s) across ${pagesWithTypes} en/zh doc page(s) and ${apiPagesWithImports} API page(s) with @rstest/* imports in ${relative(cwd(), docsRoot) || docsRoot}.\n`,
);

if (findings.length === 0) {
  stdout.write('✔ en/zh type signatures and API imports are in sync.\n');
  exit(0);
}

stdout.write(`\n✖ ${findings.length} en/zh drift issue(s):\n\n`);
for (const f of findings) {
  if (f.kind === 'signature-mismatch') {
    stdout.write(`  [${f.page}] under "${f.heading}":\n`);
    stdout.write(`    en: ${f.detail.en.replace(/\n/g, '\\n')}\n`);
    stdout.write(`    zh: ${f.detail.zh.replace(/\n/g, '\\n')}\n`);
  } else if (f.kind === 'heading-mismatch') {
    stdout.write(`  [${f.page}] heading-mismatch:\n`);
    stdout.write(`    en: ${f.detail.en}\n`);
    stdout.write(`    zh: ${f.detail.zh}\n`);
  } else if (f.kind === 'api-imports-mismatch') {
    stdout.write(`  [${f.page}] api-imports-mismatch:\n`);
    if (f.detail.enOnly.length > 0) {
      stdout.write(`    en only: ${f.detail.enOnly.join(', ')}\n`);
    }
    if (f.detail.zhOnly.length > 0) {
      stdout.write(`    zh only: ${f.detail.zhOnly.join(', ')}\n`);
    }
  } else {
    stdout.write(`  [${f.page}] ${f.kind}: ${f.detail}\n`);
  }
}
stdout.write(
  '\n  Update both English and Chinese doc pages; only comments may differ between locales.\n',
);
exit(1);
