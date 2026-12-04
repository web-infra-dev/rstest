import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { RsbuildPlugin } from '@rsbuild/core';
import { isAbsolute, join, relative } from 'pathe';
import { color, logger } from '../utils';
import type {
  CoverageMap,
  CoverageMapData,
  CoverageOptions,
  CoverageProvider,
  NormalizedCoverageOptions,
} from '../types/coverage';
import {
  CoverageProviderMap,
  createCoverageProviderLoadError,
  getCoverageProviderModuleName,
} from './install';
export { ensureCoverageProviderInstalled } from './install';
export { resolveAndMergeRawCoverage } from './resolveRawCoverage';

export const cloneCoverageMapData = (map: CoverageMap): CoverageMapData => {
  // Providers mutate the map while filtering/backfilling; blobs retain collection.
  // JSON serialization also unwraps the nested FileCoverage instances.
  return JSON.parse(JSON.stringify(map.toJSON()));
};

const virtualSetupExcludes = new WeakMap<
  NormalizedCoverageOptions,
  Set<string>
>();

export const getVirtualSetupCoverageExcludes = (
  coverage: NormalizedCoverageOptions | undefined,
): string[] => {
  if (!coverage) {
    return [];
  }
  return Array.from(virtualSetupExcludes.get(coverage) ?? []);
};

export const excludeVirtualSetupFromCoverage = (
  coverage: NormalizedCoverageOptions | undefined,
  virtualModules: Record<string, string>,
): void => {
  const setupPaths = Object.keys(virtualModules);
  if (!coverage || !setupPaths.length) {
    return;
  }

  let tracked = virtualSetupExcludes.get(coverage);
  if (!tracked) {
    tracked = new Set();
    virtualSetupExcludes.set(coverage, tracked);
  }
  for (const setupPath of setupPaths) {
    tracked.add(setupPath);
  }

  coverage.exclude = Array.from(new Set([...coverage.exclude, ...setupPaths]));
};

export const loadCoverageProvider = async (
  options: CoverageOptions,
  root: string,
): Promise<{
  CoverageProvider: typeof CoverageProvider;
  pluginCoverage: (options: NormalizedCoverageOptions) => RsbuildPlugin;
}> => {
  const rootPath = pathToFileURL(root).toString();

  const moduleName = getCoverageProviderModuleName(options);
  const require = createRequire(rootPath);
  const loadProvider = async () => {
    const modulePath = require.resolve(moduleName, {
      paths: [root],
    });
    const { pluginCoverage, CoverageProvider } = await import(
      pathToFileURL(modulePath).toString()
    );
    return {
      pluginCoverage,
      CoverageProvider,
    };
  };

  try {
    return await loadProvider();
  } catch {
    throw createCoverageProviderLoadError(moduleName, root);
  }
};

/**
 * Remove stale coverage reports from a previous run. Must run on the test-run
 * lifecycle (not an rsbuild compile hook) — browser-only mode skips the node
 * rsbuild instance, and `--passWithNoTests` with no matching files races the
 * hook against generateCoverage. See https://github.com/web-infra-dev/rstest/issues/1212.
 */
export function cleanCoverageReports(
  options: NormalizedCoverageOptions,
  preservedPaths?: string[],
): void {
  if (!options.enabled || !options.clean) {
    return;
  }
  const { reportsDirectory } = options;
  if (!fs.existsSync(reportsDirectory)) {
    return;
  }

  const pathsToPreserve = preservedPaths?.filter((path) => {
    const preservedRelativePath = relative(reportsDirectory, path);
    return (
      preservedRelativePath !== '..' &&
      !preservedRelativePath.startsWith('../') &&
      !isAbsolute(preservedRelativePath)
    );
  });

  if (pathsToPreserve?.length) {
    if (fs.lstatSync(reportsDirectory).isSymbolicLink()) {
      return;
    }

    for (const entry of fs.readdirSync(reportsDirectory)) {
      const entryPath = join(reportsDirectory, entry);
      const preservedPathsInEntry = pathsToPreserve.filter((path) => {
        const preservedRelativePath = relative(entryPath, path);
        return (
          preservedRelativePath !== '..' &&
          !preservedRelativePath.startsWith('../') &&
          !isAbsolute(preservedRelativePath)
        );
      });

      if (preservedPathsInEntry.length) {
        if (preservedPathsInEntry.some((path) => path === entryPath)) {
          continue;
        }
        cleanCoverageReports(
          {
            ...options,
            reportsDirectory: entryPath,
          },
          preservedPathsInEntry,
        );
      } else {
        fs.rmSync(entryPath, { recursive: true, force: true });
      }
    }
    return;
  }

  fs.rmSync(reportsDirectory, { recursive: true });
}

export async function createCoverageProvider(
  options: NormalizedCoverageOptions,
  root: string,
): Promise<CoverageProvider | null> {
  if (!options.enabled) {
    return null;
  }

  if (!options.provider || CoverageProviderMap[options.provider]) {
    const { CoverageProvider } = await loadCoverageProvider(options, root);
    return new CoverageProvider(options, root);
  }

  throw new Error(`Unknown coverage provider: ${options.provider}`);
}

/** The `Coverage enabled with <provider>` banner. Printed once per run. */
function logCoverageEnabled(options: NormalizedCoverageOptions): void {
  logger.log(
    ` ${color.gray('Coverage enabled with')} %s\n`,
    color.yellow(options.provider),
  );
}

/**
 * Create the coverage provider when coverage is enabled and print the
 * {@link logCoverageEnabled} banner. Returns null when disabled.
 */
export async function createCoverageProviderWithLog(
  options: NormalizedCoverageOptions,
  root: string,
): Promise<CoverageProvider | null> {
  const coverageProvider = await createCoverageProvider(options, root);
  if (coverageProvider) {
    logCoverageEnabled(options);
  }
  return coverageProvider;
}
