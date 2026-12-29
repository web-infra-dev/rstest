import path from 'node:path';
import type { Rspack } from '@rsbuild/core';
import type { InternalContext, InternalProjectContext } from '../../types';
import { resolveProjectBuildCache } from '../../utils';
import { isBrowserProject } from '../environment/isBrowserProject';

const isPersistentCache = (
  cache: Rspack.Configuration['cache'],
): cache is Rspack.PersistentCacheOptions =>
  typeof cache === 'object' && cache !== null && cache.type === 'persistent';

const findUniqueProjectByName = (
  projects: InternalProjectContext[],
  name: string | undefined,
): InternalProjectContext | undefined => {
  if (!name) {
    return undefined;
  }
  let matched: InternalProjectContext | undefined;
  for (const project of projects) {
    if (project.environmentName === name) {
      if (matched) {
        return undefined;
      }
      matched = project;
    }
  }
  return matched;
};

/**
 * Assigns explicit order-independent `cache.name` values to Rsbuild-generated
 * persistent Rspack caches so project filtering or reordering never shifts
 * Rspack's positional `-<compilerIndex>` directory suffix.
 */
export const stabilizePersistentBuildCacheNames = ({
  bundlerConfigs,
  context,
}: {
  bundlerConfigs: Rspack.Configuration[];
  context: Pick<
    InternalContext,
    | 'rootPath'
    | 'configFilePath'
    | 'configFileDependencies'
    | 'command'
    | 'normalizedConfig'
    | 'projects'
  >;
}): number => {
  type Candidate = {
    config: Rspack.Configuration;
    cache: Rspack.PersistentCacheOptions;
    proposedName: string;
    resolvedLocationKey: string;
  };

  const candidates: Candidate[] = [];
  const locationCounts = new Map<string, number>();

  const recordLocation = (location: string): string => {
    // Compare lowercased resolved paths so case-insensitive filesystems
    // (macOS/Windows) catch collisions before we drop Rspack's index suffix.
    const key = path.resolve(location).toLowerCase();
    locationCounts.set(key, (locationCounts.get(key) ?? 0) + 1);
    return key;
  };

  for (const [compilerIndex, config] of bundlerConfigs.entries()) {
    const { cache } = config;
    if (!isPersistentCache(cache)) {
      continue;
    }

    // Match Rspack's option normalization: resolve both storage fields against
    // `config.context || process.cwd()` when defined, and default missing mode
    // to `'production'`.
    const compilerContext = config.context || process.cwd();
    const storage = cache.storage;
    const directory =
      storage?.directory !== undefined
        ? path.resolve(compilerContext, storage.directory)
        : undefined;
    const explicitLocation =
      storage?.location !== undefined
        ? path.resolve(compilerContext, storage.location)
        : undefined;
    const effectiveDirectory =
      directory ?? path.resolve(compilerContext, 'node_modules/.cache/rspack');
    const mode = config.mode || 'production';

    if (explicitLocation !== undefined) {
      recordLocation(explicitLocation);
      continue;
    }

    if (cache.name !== undefined) {
      recordLocation(path.resolve(effectiveDirectory, cache.name));
      continue;
    }

    const project =
      directory !== undefined
        ? findUniqueProjectByName(context.projects, config.name)
        : undefined;
    // Skip browser projects (their batched Node `globalSetup` compiler shares
    // `cacheDirectory` with each project's separate web compiler) while still
    // recording their default Rspack location for collision checks.
    if (
      directory === undefined ||
      !project ||
      isBrowserProject(project) ||
      !resolveProjectBuildCache({ context, project })
    ) {
      const baseName = config.name ? `${config.name}-${mode}` : mode;
      const defaultName =
        compilerIndex > 0 ? `${baseName}-${compilerIndex}` : baseName;
      recordLocation(path.resolve(effectiveDirectory, defaultName));
      continue;
    }

    // Use the already-normalized environmentName directly rather than
    // re-sanitizing (which would collapse distinct names like `a$b` and `a_b`
    // when projects are filtered separately).
    const proposedName = `${project.environmentName}-${mode}`;
    const resolvedLocationKey = recordLocation(
      path.resolve(directory, proposedName),
    );

    candidates.push({
      config,
      cache,
      proposedName,
      resolvedLocationKey,
    });
  }

  let updated = 0;
  for (const candidate of candidates) {
    if ((locationCounts.get(candidate.resolvedLocationKey) ?? 0) > 1) {
      continue;
    }
    candidate.config.cache = {
      ...candidate.cache,
      name: candidate.proposedName,
    };
    updated += 1;
  }

  return updated;
};
