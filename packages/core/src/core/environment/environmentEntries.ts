import type { InternalProjectContext, ProjectEntries } from '../../types';
import {
  groupProjectEntriesByEnvironment,
  hasEntries,
  setEntriesCacheEntry,
} from './environmentGroups';
import { isBrowserProject } from './isBrowserProject';

type GlobTestSourceEntries = (name: string) => Promise<Record<string, string>>;

export const resolveRunnableProjectsByEntries = async ({
  projects,
  entriesCache,
  globTestSourceEntries,
  groupEnvironmentComments = true,
  ignoreInvalidEnvironmentComments = false,
  skipEmptyProjects = true,
}: {
  projects: InternalProjectContext[];
  entriesCache: Map<string, ProjectEntries>;
  globTestSourceEntries: GlobTestSourceEntries;
  groupEnvironmentComments?: boolean;
  ignoreInvalidEnvironmentComments?: boolean;
  skipEmptyProjects?: boolean;
}): Promise<{
  projects: InternalProjectContext[];
  entriesCache: Map<string, ProjectEntries>;
  browserProjectsToRun: InternalProjectContext[];
  nodeProjectsToRun: InternalProjectContext[];
}> => {
  await Promise.all(
    projects.map((project) => globTestSourceEntries(project.environmentName)),
  );

  const browserProjects = projects.filter(isBrowserProject);
  if (!groupEnvironmentComments) {
    const shouldRunProject = (project: InternalProjectContext): boolean =>
      !skipEmptyProjects || hasEntries(entriesCache, project.environmentName);

    return {
      projects,
      entriesCache,
      browserProjectsToRun: projects.filter(
        (project) => isBrowserProject(project) && shouldRunProject(project),
      ),
      nodeProjectsToRun: projects.filter(
        (project) => !isBrowserProject(project) && shouldRunProject(project),
      ),
    };
  }

  const grouped = await groupProjectEntriesByEnvironment({
    entriesCache,
    projects: projects.filter((project) => !isBrowserProject(project)),
    reservedProjects: projects,
    ignoreInvalidEnvironmentComments,
  });

  let resolvedEntriesCache = entriesCache;
  if (grouped.changed) {
    resolvedEntriesCache = new Map();
    for (const project of browserProjects) {
      const browserEntries = entriesCache.get(project.environmentName);
      if (browserEntries) {
        setEntriesCacheEntry(
          resolvedEntriesCache,
          project.environmentName,
          browserEntries,
        );
      }
    }
    for (const [environmentName, groupedEntries] of grouped.entriesCache) {
      setEntriesCacheEntry(
        resolvedEntriesCache,
        environmentName,
        groupedEntries,
      );
    }
  }
  const resolvedProjects = grouped.changed
    ? [...browserProjects, ...grouped.projects]
    : projects;
  const shouldRunProject = (project: InternalProjectContext): boolean =>
    !skipEmptyProjects ||
    hasEntries(resolvedEntriesCache, project.environmentName);

  return {
    projects: resolvedProjects,
    entriesCache: resolvedEntriesCache,
    browserProjectsToRun: resolvedProjects.filter(
      (project) => isBrowserProject(project) && shouldRunProject(project),
    ),
    nodeProjectsToRun: resolvedProjects.filter(
      (project) => !isBrowserProject(project) && shouldRunProject(project),
    ),
  };
};
