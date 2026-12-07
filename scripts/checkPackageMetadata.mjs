// Enforce consistent publish metadata across every non-private package under
// packages/. Plain .mjs (not .mts) so it runs across the full supported Node
// range without TypeScript stripping.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = join(rootDir, 'packages');

const EXPECTED_HOMEPAGE = 'https://rstest.rs';
const EXPECTED_BUGS_URL = 'https://github.com/web-infra-dev/rstest/issues';
const EXPECTED_REPO_URL = 'git+https://github.com/web-infra-dev/rstest.git';
const EXPECTED_REGISTRY = 'https://registry.npmjs.org/';

const rootPkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const expectedNodeEngine = rootPkg.engines?.node;

if (!expectedNodeEngine) {
  console.error('✗ Root package.json is missing engines.node');
  process.exit(1);
}

const issues = [];
let checkedCount = 0;

for (const dir of readdirSync(packagesDir).sort()) {
  let pkg;
  try {
    pkg = JSON.parse(
      readFileSync(join(packagesDir, dir, 'package.json'), 'utf8'),
    );
  } catch {
    continue;
  }

  if (pkg.private === true) {
    continue;
  }

  checkedCount += 1;
  const pkgIssues = [];

  if (pkg.engines?.node !== expectedNodeEngine) {
    pkgIssues.push(
      `engines.node should be ${JSON.stringify(expectedNodeEngine)} (got ${JSON.stringify(pkg.engines?.node)})`,
    );
  }

  if (pkg.homepage !== EXPECTED_HOMEPAGE) {
    pkgIssues.push(
      `homepage should be ${JSON.stringify(EXPECTED_HOMEPAGE)} (got ${JSON.stringify(pkg.homepage)})`,
    );
  }

  if (pkg.bugs?.url !== EXPECTED_BUGS_URL) {
    pkgIssues.push(
      `bugs.url should be ${JSON.stringify(EXPECTED_BUGS_URL)} (got ${JSON.stringify(pkg.bugs?.url)})`,
    );
  }

  const expectedDirectory = `packages/${dir}`;
  if (
    pkg.repository?.type !== 'git' ||
    pkg.repository?.url !== EXPECTED_REPO_URL ||
    pkg.repository?.directory !== expectedDirectory
  ) {
    pkgIssues.push(
      `repository should be { type: "git", url: ${JSON.stringify(EXPECTED_REPO_URL)}, directory: ${JSON.stringify(expectedDirectory)} }`,
    );
  }

  if (pkg.license !== 'MIT') {
    pkgIssues.push(
      `license should be "MIT" (got ${JSON.stringify(pkg.license)})`,
    );
  }

  if (pkg.type !== 'module') {
    pkgIssues.push(`type should be "module" (got ${JSON.stringify(pkg.type)})`);
  }

  if (
    pkg.publishConfig?.access !== 'public' ||
    pkg.publishConfig?.registry !== EXPECTED_REGISTRY
  ) {
    pkgIssues.push(
      `publishConfig should be { access: "public", registry: ${JSON.stringify(EXPECTED_REGISTRY)} }`,
    );
  }

  if (pkg.main !== undefined) {
    pkgIssues.push(
      `main should be omitted for pure ESM packages (use exports; got ${JSON.stringify(pkg.main)})`,
    );
  }

  if (typeof pkg.types !== 'string' || !pkg.types.startsWith('./')) {
    pkgIssues.push(
      `types should start with "./" (got ${JSON.stringify(pkg.types)})`,
    );
  }

  if (pkg.exports?.['./package.json'] !== './package.json') {
    pkgIssues.push(
      `exports["./package.json"] should be "./package.json" (got ${JSON.stringify(pkg.exports?.['./package.json'])})`,
    );
  }

  if (pkgIssues.length > 0) {
    issues.push({ name: pkg.name ?? `packages/${dir}`, pkgIssues });
  }
}

if (checkedCount === 0) {
  console.error('✗ No publishable packages found under packages/');
  process.exit(1);
}

if (issues.length > 0) {
  console.error('✗ Publishable package metadata check failed:\n');
  for (const { name, pkgIssues } of issues) {
    console.error(`  ${name}`);
    for (const issue of pkgIssues) {
      console.error(`    - ${issue}`);
    }
  }
  process.exit(1);
}

console.log(
  `✓ All ${checkedCount} publishable packages under packages/ pass metadata checks`,
);
