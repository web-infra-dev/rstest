import type {
  CoverageProvider,
  NormalizedCoverageOptions,
  WorkerContext,
} from '../../types';

// Keep only the latest project. A worker can alternate between projects that
// share a root but have different coverage filters.
let cached:
  | {
      project: string;
      projectRoot: string;
      buildId: number;
      name: NormalizedCoverageOptions['provider'];
      provider: CoverageProvider;
    }
  | undefined;

export async function getWorkerCoverageProvider(
  options: NormalizedCoverageOptions,
  {
    project,
    projectRoot,
    buildId,
  }: Pick<WorkerContext, 'project' | 'projectRoot' | 'buildId'>,
  reuseModules: boolean,
): Promise<CoverageProvider | null> {
  if (
    reuseModules &&
    cached?.project === project &&
    cached.projectRoot === projectRoot &&
    cached.buildId === buildId &&
    cached.name === options.provider
  ) {
    return cached.provider;
  }

  const { createCoverageProvider } = await import('../../coverage');
  const provider = await createCoverageProvider(options, projectRoot);
  cached =
    reuseModules && provider?.supportsWorkerReuse
      ? { project, projectRoot, buildId, name: options.provider, provider }
      : undefined;
  return provider;
}
