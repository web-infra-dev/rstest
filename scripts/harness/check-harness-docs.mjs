#!/usr/bin/env node

// Deterministic drift checker for the agent-harness docs (AGENTS.md files and
// .agents/skills/*/SKILL.md). Modeled on
// .agents/skills/api-doc-sync/scripts/check-type-blocks.mjs: per-violation
// messages, non-zero exit on drift.
//
// Markdown and shell are parsed by `marked` and `shell-quote` (both zero
// dependency) rather than by regex. Hand-rolled fence/quote matching fails
// silently — an info string like ```bash title="x" used to leave the opening
// fence unrecognized, so the *closing* fence opened a block and the rest of the
// doc went unchecked with no diagnostic. Regex is kept only where the task is
// classification, not parsing.
//
// Hard checks (exit 1 on any violation):
//   C1 — index, reachability, symlink, and skill frontmatter:
//        - root AGENTS.md references every tracked packages/*/AGENTS.md and
//          website/AGENTS.md, and its "## Monorepo structure" section (when
//          present) lists every tracked packages/* package directory.
//        - nested packages/<pkg>/<subpath>/AGENTS.md files are referenced by
//          their owning packages/<pkg>/AGENTS.md.
//        - .claude/skills is a symlink targeting ../.agents/skills.
//        - every tracked .agents/skills/<dir>/SKILL.md has YAML frontmatter
//          with `name` matching <dir> and a non-empty `description`.
//   C2 — command/script validity in ```bash fences and inline command codespans
//        (`shell-quote` splits words, strips quotes, and drops comments):
//        tracks `cd <dir> &&`, strips leading `VAR=val` env prefixes, unwraps
//        `pnpm run`, and validates `pnpm --filter <pkg> <script>`, `npm run`,
//        bare `pnpm <script>`, and `node <repo-script>`.
//   C3 — inline-code tokens shaped like repo paths exist on disk (resolved
//        against the doc's directory, its owning package dir, and repo root).
//        `file:line` anchors are forbidden in AGENTS.md (Altitude rule).
//        Runtime/output prefixes (dist/, coverage/, node_modules/,
//        .rstest-temp) are skipped by rule. Also validates `// See <doc>.md`
//        code pointers in tracked source files under packages/.
//
// Soft warnings (exit 0; printed to stderr in human mode):
//   W1 — size/density budgets to prevent write-only doc sedimentation:
//        - AGENTS.md word count > 1,500
//        - single AGENTS.md list-item line > 80 words
//        - SKILL.md word count > 2,000
//
// Usage:
//   node scripts/harness/check-harness-docs.mjs          # human output, exit 1 on drift
//   node scripts/harness/check-harness-docs.mjs --json   # JSON { violations, warnings }
//
// Non-goals: no prose/behavioral checking, no signature checking (api-doc-sync
// owns that), no auto-fix.

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { argv, exit, stderr, stdout } from 'node:process';
import { Lexer } from 'marked';
import { parse as parseShellWords } from 'shell-quote';

const asJson = argv.slice(2).includes('--json');

const AGENTS_WORD_BUDGET = 1500;
const BULLET_WORD_BUDGET = 80;
const SKILL_WORD_BUDGET = 2000;

const repoRoot = resolve(
  execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim(),
);

function git(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
}

/** Repo-relative doc paths: every AGENTS.md and every tracked/new skill SKILL.md. */
const docFiles = git([
  'ls-files',
  '--cached',
  '--others',
  '--exclude-standard',
  '--',
  '*AGENTS.md',
  '.agents/skills/*/SKILL.md',
])
  .split('\n')
  .filter(Boolean)
  .sort();

/** Direct package dir names under `packages/` that actually hold a package.json. */
const trackedPackageNames = git([
  'ls-files',
  '--cached',
  '--others',
  '--exclude-standard',
  '--',
  'packages/*/package.json',
])
  .split('\n')
  .filter(Boolean)
  .map((p) => p.split('/')[1])
  .sort();

// ---------------------------------------------------------------------------
// Workspace model: package dirs, name → dir, script tables.
// ---------------------------------------------------------------------------

/** Globs from pnpm-workspace.yaml's `packages:` list (flat, quoted strings). */
function workspaceGlobs() {
  const lines = readFileSync(
    join(repoRoot, 'pnpm-workspace.yaml'),
    'utf8',
  ).split('\n');
  const globs = [];
  let inPackages = false;
  for (const line of lines) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    const m = /^\s+-\s+['"]?([^'"#]+?)['"]?\s*$/.exec(line);
    if (m) globs.push(m[1]);
    else if (line.trim() !== '') inPackages = false;
  }
  return globs;
}

/** Dirs under `dir` (recursive) containing a package.json, build dirs skipped. */
function findPackageDirs(dir, recursive) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  if (entries.some((e) => e.isFile() && e.name === 'package.json')) {
    out.push(dir);
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (
      e.name === 'node_modules' ||
      e.name === 'dist' ||
      e.name.startsWith('.')
    )
      continue;
    const child = join(dir, e.name);
    if (recursive) out.push(...findPackageDirs(child, true));
    else if (existsSync(join(child, 'package.json'))) out.push(child);
  }
  return out;
}

const pkgJsonCache = new Map();
/** Parsed package.json for an absolute package dir, or null. */
function readPkg(dir) {
  if (!pkgJsonCache.has(dir)) {
    let parsed = null;
    try {
      parsed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    } catch {
      // leave null: caller treats it as "no package here"
    }
    pkgJsonCache.set(dir, parsed);
  }
  return pkgJsonCache.get(dir);
}

const workspaceDirs = new Set([repoRoot]);
for (const glob of workspaceGlobs()) {
  if (glob.endsWith('/**')) {
    for (const d of findPackageDirs(join(repoRoot, glob.slice(0, -3)), true))
      workspaceDirs.add(d);
  } else if (glob.endsWith('/*')) {
    for (const d of findPackageDirs(join(repoRoot, glob.slice(0, -2)), false))
      workspaceDirs.add(d);
  } else if (existsSync(join(repoRoot, glob, 'package.json'))) {
    workspaceDirs.add(join(repoRoot, glob));
  }
}

/** Workspace package name → absolute dir. */
const nameToDir = new Map();
for (const dir of workspaceDirs) {
  const pkg = readPkg(dir);
  if (pkg?.name && !nameToDir.has(pkg.name)) nameToDir.set(pkg.name, dir);
}

/** Nearest workspace package dir at or above `absDir` (repo root at worst). */
function owningPackageDir(absDir) {
  let dir = absDir;
  while (dir.startsWith(repoRoot)) {
    if (readPkg(dir)) return dir;
    if (dir === repoRoot) break;
    dir = dirname(dir);
  }
  return repoRoot;
}

// ---------------------------------------------------------------------------
// Doc parsing: marked's lexer, flattened into positioned events.
// ---------------------------------------------------------------------------

/**
 * Flatten a doc into ordered events: `heading` (section state for C1),
 * `command` (one per line of a ```bash fence, for C2), and `codespan` (inline
 * code outside code blocks, for C2/C3).
 */
function docEvents(src) {
  const lineStarts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '\n') lineStarts.push(i + 1);
  }
  const lineOf = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  const events = [];
  let cursor = 0;
  const enter = (raw) => {
    const idx = src.indexOf(raw, cursor);
    if (idx === -1) return cursor;
    cursor = idx;
    return idx;
  };
  const take = (raw) => {
    const idx = src.indexOf(raw, cursor);
    if (idx === -1) return cursor;
    cursor = idx + raw.length;
    return idx;
  };

  const walk = (tokens) => {
    for (const token of tokens ?? []) {
      if (token.type === 'code') {
        const startLine = lineOf(take(token.raw));
        if ((token.lang ?? '').trim().split(/\s+/)[0] !== 'bash') continue;
        for (const [i, text] of token.text.split('\n').entries()) {
          events.push({ kind: 'command', line: startLine + 1 + i, text });
        }
        continue;
      }
      if (token.type === 'codespan') {
        const line = lineOf(take(token.raw));
        events.push({ kind: 'codespan', line, text: token.text });
        continue;
      }
      const start = token.raw === undefined ? cursor : enter(token.raw);
      if (token.type === 'heading') {
        events.push({
          kind: 'heading',
          line: lineOf(start),
          depth: token.depth,
          text: token.text,
        });
      }
      walk(token.tokens);
      walk(token.items);
      if (token.header) walk(token.header.flatMap((cell) => cell.tokens ?? []));
      if (token.rows) {
        walk(token.rows.flat().flatMap((cell) => cell.tokens ?? []));
      }
    }
  };
  walk(Lexer.lex(src));
  return events;
}

const docCache = new Map();
/** `{ text, events }` for a repo-relative doc path; read and lexed once. */
function parsedDoc(doc) {
  if (!docCache.has(doc)) {
    const text = readFileSync(join(repoRoot, doc), 'utf8');
    docCache.set(doc, { text, events: docEvents(text) });
  }
  return docCache.get(doc);
}

// ---------------------------------------------------------------------------
// Violations (hard) and warnings (soft).
// ---------------------------------------------------------------------------

const violations = [];
const warnings = [];

function report(check, file, line, token, message) {
  violations.push({ check, file, line, token, message });
}

function warn(check, file, line, token, message) {
  warnings.push({ check, file, line, token, message });
}

// ---------------------------------------------------------------------------
// C1 — root index, nested reachability, .claude/skills symlink, skill frontmatter.
// ---------------------------------------------------------------------------

const rootDoc = parsedDoc('AGENTS.md').text;
const structureSection = (() => {
  const headings = parsedDoc('AGENTS.md').events.filter(
    (e) => e.kind === 'heading',
  );
  const startAt = headings.findIndex(
    (h) => h.depth === 2 && h.text === 'Monorepo structure',
  );
  if (startAt === -1) return null;
  const end = headings.slice(startAt + 1).find((h) => h.depth <= 2);
  const lines = rootDoc.split('\n');
  return lines
    .slice(headings[startAt].line - 1, end ? end.line - 1 : lines.length)
    .join('\n');
})();

for (const name of trackedPackageNames) {
  if (
    docFiles.includes(`packages/${name}/AGENTS.md`) &&
    !rootDoc.includes(`packages/${name}/AGENTS.md`)
  ) {
    report(
      'C1',
      'AGENTS.md',
      null,
      `packages/${name}/AGENTS.md`,
      `packages/${name}/AGENTS.md exists but is not referenced in root AGENTS.md`,
    );
  }
  if (
    structureSection !== null &&
    !structureSection.includes(`\`packages/${name}/\``)
  ) {
    report(
      'C1',
      'AGENTS.md',
      null,
      `packages/${name}/`,
      `packages/${name}/ is missing from the "Monorepo structure" section of root AGENTS.md`,
    );
  }
}

if (
  docFiles.includes('website/AGENTS.md') &&
  !rootDoc.includes('website/AGENTS.md')
) {
  report(
    'C1',
    'AGENTS.md',
    null,
    'website/AGENTS.md',
    'website/AGENTS.md exists but is not referenced in root AGENTS.md',
  );
}

// Nested packages/<pkg>/<subpath>/AGENTS.md must be linked from packages/<pkg>/AGENTS.md.
for (const doc of docFiles) {
  const m = /^packages\/([^/]+)\/(.+\/AGENTS\.md)$/.exec(doc);
  if (!m) continue;
  const [, pkgName, relFromPkg] = m;
  const parentDoc = `packages/${pkgName}/AGENTS.md`;
  if (!docFiles.includes(parentDoc)) {
    report(
      'C1',
      doc,
      null,
      parentDoc,
      `nested doc ${doc} has no parent ${parentDoc} to make it reachable`,
    );
    continue;
  }
  const parentText = parsedDoc(parentDoc).text;
  if (!parentText.includes(relFromPkg) && !parentText.includes(doc)) {
    report(
      'C1',
      parentDoc,
      null,
      doc,
      `nested doc ${doc} is not referenced in ${parentDoc}`,
    );
  }
}

// .claude/skills symlink parity (accepts git's plain-text stub on Windows when core.symlinks=false).
const claudeSkillsPath = join(repoRoot, '.claude/skills');
try {
  const stat = lstatSync(claudeSkillsPath);
  let target = null;
  if (stat.isSymbolicLink()) {
    target = readlinkSync(claudeSkillsPath).replace(/\\/g, '/');
  } else if (process.platform === 'win32' && stat.isFile()) {
    target = readFileSync(claudeSkillsPath, 'utf8').trim().replace(/\\/g, '/');
  }
  if (target === null) {
    report(
      'C1',
      '.claude/skills',
      null,
      '.claude/skills',
      '.claude/skills must be a symlink targeting ../.agents/skills',
    );
  } else if (target !== '../.agents/skills') {
    report(
      'C1',
      '.claude/skills',
      null,
      target,
      `.claude/skills symlink points to "${target}", expected "../.agents/skills"`,
    );
  }
} catch {
  report(
    'C1',
    '.claude/skills',
    null,
    '.claude/skills',
    '.claude/skills symlink is missing (expected target ../.agents/skills)',
  );
}

/** Extract `name` and `description` from leading YAML frontmatter, or null if absent. */
function parseSkillFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!m) return null;
  const lines = m[1].split(/\r?\n/);
  const fields = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const [, key, rawVal] = kv;
    let val = rawVal.trim();
    if (val === '>' || val === '>-' || val === '|' || val === '|-') {
      const block = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i++;
        block.push(lines[i].trim());
      }
      val = block.join(' ').trim();
    } else if (
      (val.startsWith("'") && val.endsWith("'")) ||
      (val.startsWith('"') && val.endsWith('"'))
    ) {
      val = val.slice(1, -1).trim();
    }
    fields[key] = val;
  }
  return fields;
}

for (const doc of docFiles) {
  const m = /^\.agents\/skills\/([^/]+)\/SKILL\.md$/.exec(doc);
  if (!m) continue;
  const dirName = m[1];
  const fm = parseSkillFrontmatter(parsedDoc(doc).text);
  if (!fm) {
    report(
      'C1',
      doc,
      1,
      'frontmatter',
      'SKILL.md is missing leading YAML frontmatter',
    );
    continue;
  }
  if (fm.name !== dirName) {
    report(
      'C1',
      doc,
      1,
      fm.name ?? '',
      `frontmatter name "${fm.name ?? ''}" does not match skill directory "${dirName}"`,
    );
  }
  if (!fm.description) {
    report(
      'C1',
      doc,
      1,
      'description',
      'SKILL.md frontmatter requires a non-empty description',
    );
  }
}

// ---------------------------------------------------------------------------
// C2 — command/script validity in ```bash fences and inline command codespans.
// ---------------------------------------------------------------------------

// pnpm subcommands / bins that are not workspace scripts.
const PNPM_BIN_ALLOWLIST = new Set(['rstest', 'install', 'dlx', 'exec']);

/** Operators that end one command and start the next. */
const COMMAND_SEPARATORS = new Set(['&&', '||', ';', '|', '&']);

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const INLINE_COMMAND_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:pnpm(?:\s|$)|npm\s+run(?:\s|$)|cd\s+\S+\s*&&|node\s+\S+\.(?:m?js|cjs|m?ts)(?:\s|$))/;

function scriptsOf(dir) {
  return new Set(Object.keys(readPkg(dir)?.scripts ?? {}));
}

function commandsOf(text) {
  const rawTokens = parseShellWords(text);
  const commands = [[]];
  for (let i = 0; i < rawTokens.length; i++) {
    const word = rawTokens[i];
    // Recombine doc placeholders like `<package>` that shell-quote splits as
    // `<`, `package`, `>` redirection operators.
    if (
      word?.op === '<' &&
      typeof rawTokens[i + 1] === 'string' &&
      rawTokens[i + 2]?.op === '>'
    ) {
      commands.at(-1).push(`<${rawTokens[i + 1]}>`);
      i += 2;
      continue;
    }
    if (typeof word === 'string') {
      commands.at(-1).push(word);
      continue;
    }
    if (word.comment !== undefined) break;
    if (word.op === 'glob') commands.at(-1).push(word.pattern);
    else if (COMMAND_SEPARATORS.has(word.op)) commands.push([]);
  }
  return commands.filter((words) => words.length > 0);
}

function isScriptPlaceholder(script) {
  return !script || script.startsWith('-') || script.includes('<');
}

function checkBashLine(doc, docDirAbs, line, text) {
  let lineCwd = repoRoot;

  for (const rawWords of commandsOf(text)) {
    const command = rawWords.join(' ');
    const words = [...rawWords];
    while (words.length > 0 && ENV_ASSIGN_RE.test(words[0])) {
      words.shift();
    }
    if (words.length === 0) continue;

    if (words[0] === 'cd' && words[1]) {
      const target = words[1];
      if (!target.includes('<') && target !== '-' && !target.startsWith('-')) {
        const fromCurrent = resolve(lineCwd, target);
        const fromRoot = resolve(repoRoot, target);
        if (existsSync(fromCurrent)) lineCwd = fromCurrent;
        else if (existsSync(fromRoot)) lineCwd = fromRoot;
      }
      continue;
    }

    if (words[0] === 'node' && words[1]) {
      const scriptArg = words[1];
      if (
        !scriptArg.startsWith('-') &&
        !scriptArg.includes('<') &&
        !scriptArg.includes('*') &&
        (scriptArg.includes('/') || /\.(?:m?js|cjs|m?ts)$/.test(scriptArg))
      ) {
        const exists =
          existsSync(resolve(lineCwd, scriptArg)) ||
          existsSync(resolve(docDirAbs, scriptArg)) ||
          existsSync(resolve(repoRoot, scriptArg));
        if (!exists) {
          report(
            'C2',
            doc,
            line,
            command,
            `\`${command}\`: script "${scriptArg}" does not exist on disk`,
          );
        }
      }
      continue;
    }

    if (words[0] === 'pnpm' && words[1] === '--filter') {
      const spec = words[2] ?? '';
      const rest = words.slice(3);
      if (rest[0] === 'run') rest.shift();
      const script = rest[0];
      if (/[*?{}<>]/.test(spec)) continue;
      const pkgDir = spec.startsWith('./')
        ? join(repoRoot, spec)
        : nameToDir.get(spec);
      if (!pkgDir || !readPkg(pkgDir)) {
        report(
          'C2',
          doc,
          line,
          command,
          `\`${command}\`: no workspace package matches filter "${spec}"`,
        );
        continue;
      }
      if (isScriptPlaceholder(script)) continue;
      if (!scriptsOf(pkgDir).has(script)) {
        report(
          'C2',
          doc,
          line,
          command,
          `\`${command}\`: package "${spec}" has no script "${script}"`,
        );
      }
      continue;
    }

    if (words[0] === 'npm' && words[1] === 'run') {
      const script = words[2] ?? '';
      if (isScriptPlaceholder(script)) continue;
      const base = lineCwd !== repoRoot ? lineCwd : docDirAbs;
      const owning = owningPackageDir(base);
      if (!scriptsOf(owning).has(script)) {
        report(
          'C2',
          doc,
          line,
          command,
          `\`${command}\`: no script "${script}" in ${relative(repoRoot, join(owning, 'package.json'))}`,
        );
      }
      continue;
    }

    if (words[0] === 'pnpm' && words[1]) {
      const word = words[1] === 'run' ? words[2] : words[1];
      if (!word || isScriptPlaceholder(word)) continue;
      if (!/^[a-z][a-z0-9:._-]*$/.test(word)) continue;
      if (words[1] !== 'run' && PNPM_BIN_ALLOWLIST.has(word)) continue;

      if (lineCwd !== repoRoot) {
        const targetPkg = owningPackageDir(lineCwd);
        if (!scriptsOf(targetPkg).has(word)) {
          report(
            'C2',
            doc,
            line,
            command,
            `\`${command}\`: "${word}" is not a script in ${relative(repoRoot, join(targetPkg, 'package.json'))}`,
          );
        }
        continue;
      }

      const owning = owningPackageDir(docDirAbs);
      const ok =
        scriptsOf(repoRoot).has(word) ||
        (owning !== repoRoot && scriptsOf(owning).has(word));
      if (!ok) {
        report(
          'C2',
          doc,
          line,
          command,
          `\`${command}\`: "${word}" is neither a root script nor a script of the doc's package`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// C3 — inline-code path existence, AGENTS.md file:line ban, and // See pointers.
// ---------------------------------------------------------------------------

const PATH_SKIP_PREFIXES = [
  'dist/',
  'coverage/',
  'node_modules/',
  '.rstest-temp',
];

const FILE_LINE_RE = /:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/;

function looksLikeRepoPath(bases, token) {
  const head = token.split('/')[0];
  if (head === '..') return true;
  if (head === '' || head === '.') return false;
  return bases.some((base) => {
    const candidate = join(base, head);
    return existsSync(candidate) && lstatSync(candidate).isDirectory();
  });
}

function checkPathToken(doc, docDirAbs, owningDirAbs, line, token) {
  if (/[\s*?{}<>$()`,]/.test(token)) return;
  if (token.includes('://') || token.includes('...')) return;
  if (token.startsWith('@')) return;
  if (!token.includes('/')) return;
  const bases = [docDirAbs, owningDirAbs, repoRoot];
  if (!looksLikeRepoPath(bases, token)) return;
  const bare = token.replace(/^(\.\.\/)+|^\.\//, '');
  if (
    PATH_SKIP_PREFIXES.some((p) => bare.startsWith(p) || bare.includes(`/${p}`))
  )
    return;

  if (doc.endsWith('AGENTS.md') && FILE_LINE_RE.test(token)) {
    report(
      'C3',
      doc,
      line,
      token,
      `\`${token}\`: file:line references are forbidden in AGENTS.md (Altitude rule); refer to symbols instead`,
    );
    return;
  }

  const path = token.replace(FILE_LINE_RE, '').replace(/\/$/, '');
  if (existsSync(resolve(docDirAbs, path))) return;
  if (existsSync(resolve(owningDirAbs, path))) return;
  if (existsSync(resolve(repoRoot, path))) return;
  report(
    'C3',
    doc,
    line,
    token,
    `path \`${token}\` resolves against neither ${dirname(doc) || '.'}/ nor its package root nor the repo root`,
  );
}

// Validate `// See <doc>.md` comments in tracked/new source files under packages/.
const SEE_DOC_RE =
  /\/\/\s*See\s+((?:\.\.?\/|packages\/|\.agents\/|website\/)[^\s"'`),;]+\.md)\b/g;

function checkSourceSeePointers() {
  const sourceFiles = git([
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '--',
    'packages/**/*.ts',
    'packages/**/*.tsx',
    'packages/**/*.mts',
    'packages/**/*.cts',
    'packages/**/*.js',
    'packages/**/*.mjs',
  ])
    .split('\n')
    .filter(Boolean);

  for (const relFile of sourceFiles) {
    const absFile = join(repoRoot, relFile);
    let content;
    try {
      content = readFileSync(absFile, 'utf8');
    } catch {
      continue;
    }
    if (!content.includes('.md')) continue;
    const fileDirAbs = dirname(absFile);
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      for (const match of lines[i].matchAll(SEE_DOC_RE)) {
        const target = match[1];
        const exists = target.startsWith('.')
          ? existsSync(resolve(fileDirAbs, target))
          : existsSync(resolve(repoRoot, target));
        if (!exists) {
          report(
            'C3',
            relFile,
            i + 1,
            target,
            `\`// See ${target}\` points to a markdown doc that does not exist`,
          );
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// W1 — soft word-count & bullet-density warnings (non-blocking).
// ---------------------------------------------------------------------------

function wordCount(text) {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function checkBudgets(doc, text) {
  const words = wordCount(text);
  if (doc.endsWith('AGENTS.md')) {
    if (words > AGENTS_WORD_BUDGET) {
      warn(
        'W1',
        doc,
        null,
        `${words}W`,
        `${words} words exceeds ${AGENTS_WORD_BUDGET}W soft budget — consider pruning or moving mechanics to source JSDoc`,
      );
    }
    const lines = text.split('\n');
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*(?:```|~~~)/.test(lines[i])) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      if (/^\s*-\s+/.test(lines[i])) {
        const bw = wordCount(lines[i].replace(/^\s*-\s+/, ''));
        if (bw > BULLET_WORD_BUDGET) {
          warn(
            'W1',
            doc,
            i + 1,
            `${bw}W`,
            `bullet has ${bw} words (soft limit ${BULLET_WORD_BUDGET}W) — split or tighten`,
          );
        }
      }
    }
  } else if (doc.endsWith('SKILL.md') && words > SKILL_WORD_BUDGET) {
    warn(
      'W1',
      doc,
      null,
      `${words}W`,
      `${words} words exceeds ${SKILL_WORD_BUDGET}W soft budget — consider moving reference material to a sibling file`,
    );
  }
}

// ---------------------------------------------------------------------------
// Scan every doc for C2 / C3 / W1, plus code // See pointers.
// ---------------------------------------------------------------------------

for (const doc of docFiles) {
  const docDirAbs = join(repoRoot, dirname(doc));
  const owning = owningPackageDir(docDirAbs);
  const { text, events } = parsedDoc(doc);

  checkBudgets(doc, text);

  for (const event of events) {
    if (event.kind === 'command') {
      checkBashLine(doc, docDirAbs, event.line, event.text);
      continue;
    }
    if (event.kind === 'codespan') {
      if (INLINE_COMMAND_RE.test(event.text.trim())) {
        checkBashLine(doc, docDirAbs, event.line, event.text.trim());
      } else {
        checkPathToken(doc, docDirAbs, owning, event.line, event.text);
      }
    }
  }
}

checkSourceSeePointers();

// ---------------------------------------------------------------------------
// Output.
// ---------------------------------------------------------------------------

const sortFindings = (a, b) =>
  a.check.localeCompare(b.check) ||
  a.file.localeCompare(b.file) ||
  (a.line ?? 0) - (b.line ?? 0);

violations.sort(sortFindings);
warnings.sort(sortFindings);

if (asJson) {
  stdout.write(`${JSON.stringify({ violations, warnings }, null, 2)}\n`);
  exit(violations.length > 0 ? 1 : 0);
}

for (const w of warnings) {
  const loc = w.line === null ? w.file : `${w.file}:${w.line}`;
  stderr.write(`WARN ${w.check} ${loc}: ${w.message}\n`);
}

for (const v of violations) {
  const loc = v.line === null ? v.file : `${v.file}:${v.line}`;
  stdout.write(`${v.check} ${loc}: ${v.message}\n`);
}
exit(violations.length > 0 ? 1 : 0);
