import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, rs } from '@rstest/core';
import { withDefaultConfig } from '../../src/config';
import { loadCoverageProvider } from '../../src/coverage';
import { getWorkerCoverageProvider } from '../../src/runtime/worker/coverage';
import {
  ensureCoverageProviderInstalled,
  installCoverageProvider,
} from '../../src/coverage/install';

const mockProviderPackage = (root: string, name = 'istanbul') => {
  const providerDir = path.join(root, `node_modules/@rstest/coverage-${name}`);
  fs.mkdirSync(providerDir, { recursive: true });
  fs.writeFileSync(
    path.join(providerDir, 'package.json'),
    JSON.stringify({ type: 'module', main: 'index.js' }),
  );
  fs.writeFileSync(
    path.join(providerDir, 'index.js'),
    [
      name === 'v8'
        ? 'export class CoverageProvider { supportsWorkerReuse = true; }'
        : 'export class CoverageProvider {}',
      'export const pluginCoverage = () => ({ name: "mock-coverage" });',
    ].join('\n'),
  );
};

describe('loadCoverageProvider', () => {
  afterEach(() => {
    rs.resetAllMocks();
  });

  it('asks whether to install the coverage provider and loads it after install', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rstest-provider-'));

    try {
      const confirm = rs.fn<() => Promise<boolean>>(() =>
        Promise.resolve(true),
      );
      const packageInstaller = rs.fn(async (_packageName, options) => {
        mockProviderPackage(options.cwd);
      });
      const installer = (moduleName: string, cwd: string) =>
        installCoverageProvider(moduleName, cwd, {
          confirm,
          installPackage: packageInstaller,
        });

      await ensureCoverageProviderInstalled({ enabled: true }, root, {
        installer,
      });
      const provider = await loadCoverageProvider({ enabled: true }, root);

      expect(confirm).toHaveBeenCalledWith({
        message:
          '@rstest/coverage-istanbul is required for coverage. Install it now?',
        initialValue: true,
      });
      expect(packageInstaller).toHaveBeenCalledWith(
        `@rstest/coverage-istanbul@${RSTEST_VERSION}`,
        {
          cwd: root,
          dev: true,
          silent: false,
        },
      );
      expect(provider.CoverageProvider).toBeDefined();
      expect(
        provider.pluginCoverage(
          withDefaultConfig({ coverage: { enabled: true } }).coverage,
        ).name,
      ).toBe('mock-coverage');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

it('reuses opted-in worker providers only within one project and build', async ({
  onTestFinished,
}) => {
  const projectRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'rstest-worker-coverage-'),
  );
  onTestFinished(() =>
    fs.rmSync(projectRoot, { recursive: true, force: true }),
  );
  mockProviderPackage(projectRoot, 'v8');
  mockProviderPackage(projectRoot);
  const context = { project: 'a', projectRoot, buildId: 1 };
  const { coverage } = withDefaultConfig({
    coverage: { enabled: true, provider: 'v8' },
  });
  const first = await getWorkerCoverageProvider(coverage, context, true);
  expect(first).toBeTruthy();
  expect(await getWorkerCoverageProvider({ ...coverage }, context, true)).toBe(
    first,
  );
  const sibling = { ...context, project: 'b' };
  const other = await getWorkerCoverageProvider(coverage, sibling, true);
  expect(other).not.toBe(first);
  const rebuilt = { ...sibling, buildId: 2 };
  const next = await getWorkerCoverageProvider(coverage, rebuilt, true);
  expect(next).not.toBe(other);
  expect(await getWorkerCoverageProvider(coverage, rebuilt, false)).not.toBe(
    next,
  );

  const legacy = withDefaultConfig({
    coverage: { enabled: true, provider: 'istanbul' },
  }).coverage;
  const fresh = await getWorkerCoverageProvider(legacy, context, true);
  expect(await getWorkerCoverageProvider(legacy, context, true)).not.toBe(
    fresh,
  );
});
