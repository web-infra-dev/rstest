import type {
  InternalProjectContext,
  NormalizedProjectConfig,
  ProjectEntries,
  TestEnvironmentModuleReference,
} from '../../types';
import type { EnvironmentComment } from '../../utils';
import {
  applyEnvironmentComment,
  parseEnvironmentCommentFromFile,
} from '../../utils';

const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }

  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  }

  return JSON.stringify(value);
};

export const formatEnvironmentName = (name: string): string =>
  name.replace(/[^a-zA-Z0-9\-_$]/g, '_');

const formatGroupName = (projectName: string, groupIndex: number): string =>
  `${projectName}-environment-${groupIndex}`;

export const getSourceEnvironmentName = (
  project: InternalProjectContext,
): string =>
  project._environmentGroup?.sourceEnvironmentName ?? project.environmentName;

export const getSourceProjectName = (project: InternalProjectContext): string =>
  project._environmentGroup?.sourceProjectName ?? project.name;

type ReservedGroupNames = {
  projectNames: Set<string>;
  environmentNames: Set<string>;
};

export const createReservedGroupNames = (
  projects: readonly InternalProjectContext[],
): ReservedGroupNames => {
  const projectNames = new Set<string>();
  const environmentNames = new Set<string>();

  for (const project of projects) {
    const sourceProjectName = getSourceProjectName(project);
    projectNames.add(project.name);
    projectNames.add(sourceProjectName);
    environmentNames.add(project.environmentName);
    environmentNames.add(formatEnvironmentName(project.name));
    environmentNames.add(getSourceEnvironmentName(project));
    environmentNames.add(formatEnvironmentName(sourceProjectName));
  }

  return { projectNames, environmentNames };
};

export const allocateDerivedGroupName = (
  projectName: string,
  reserved: ReservedGroupNames,
): { name: string; environmentName: string } => {
  let groupIndex = 1;
  while (true) {
    const name = formatGroupName(projectName, groupIndex);
    const environmentName = formatEnvironmentName(name);
    if (
      !reserved.projectNames.has(name) &&
      !reserved.environmentNames.has(environmentName)
    ) {
      reserved.projectNames.add(name);
      reserved.environmentNames.add(environmentName);
      return { name, environmentName };
    }
    groupIndex += 1;
  }
};

// Environment names are reserved globally before splitting; fail fast on a
// duplicate key instead of silently overwriting another project's entries.
export const setEntriesCacheEntry = (
  entriesCache: Map<string, ProjectEntries>,
  environmentName: string,
  entries: ProjectEntries,
): void => {
  if (entriesCache.has(environmentName)) {
    throw new Error(
      `Duplicate environment name "${environmentName}" while building project entries.`,
    );
  }
  entriesCache.set(environmentName, entries);
};

export const hasEntries = (
  entriesCache: Map<string, ProjectEntries>,
  environmentName: string,
): boolean =>
  Object.keys(entriesCache.get(environmentName)?.entries || {}).length > 0;

const getProjectEnvironmentKey = (project: InternalProjectContext): string =>
  stableJson(project.normalizedConfig.testEnvironment);

export const getEnvironmentKey = (
  testEnvironment: NormalizedProjectConfig['testEnvironment'],
  moduleReference?: TestEnvironmentModuleReference,
): string => {
  const configKey = stableJson(testEnvironment);
  if (!moduleReference) {
    return configKey;
  }

  return [
    configKey,
    moduleReference.name,
    moduleReference.packageName,
    moduleReference.resolvedPath,
    moduleReference.bundlePath ?? '',
  ].join('\0');
};

const COMMENT_BATCH_SIZE = 16;

const readEnvironmentComments = async (
  entries: [string, string][],
  ignoreInvalid: boolean,
): Promise<(EnvironmentComment | null)[]> => {
  const comments: (EnvironmentComment | null)[] = [];
  for (let i = 0; i < entries.length; i += COMMENT_BATCH_SIZE) {
    // Bound open files and preserve the first error in entry order.
    const results = await Promise.allSettled(
      entries
        .slice(i, i + COMMENT_BATCH_SIZE)
        .map(([, file]) => parseEnvironmentCommentFromFile(file)),
    );
    for (const result of results) {
      if (result.status === 'rejected' && !ignoreInvalid) {
        throw result.reason;
      }
      comments.push(result.status === 'fulfilled' ? result.value : null);
    }
  }
  return comments;
};

export const groupProjectEntriesByEnvironment = async ({
  entriesCache,
  projects,
  reservedProjects = [],
  ignoreInvalidEnvironmentComments = false,
}: {
  entriesCache: Map<string, ProjectEntries>;
  projects: InternalProjectContext[];
  reservedProjects?: readonly InternalProjectContext[];
  ignoreInvalidEnvironmentComments?: boolean;
}): Promise<{
  entriesCache: Map<string, ProjectEntries>;
  projects: InternalProjectContext[];
  changed: boolean;
}> => {
  const groupedEntriesCache = new Map<string, ProjectEntries>();
  const groupedProjects: InternalProjectContext[] = [];
  const reservedNames = createReservedGroupNames([
    ...projects,
    ...reservedProjects,
  ]);
  let changed = false;

  for (const project of projects) {
    const projectEntries = entriesCache.get(project.environmentName);
    if (!projectEntries) {
      groupedProjects.push(project);
      continue;
    }

    const groups = new Map<
      string,
      {
        config: NormalizedProjectConfig;
        entries: Record<string, string>;
        environmentComment?: EnvironmentComment;
        hasImplicitEntries: boolean;
      }
    >();

    const projectEntryItems = Object.entries(projectEntries.entries);
    if (projectEntryItems.length === 0) {
      groupedProjects.push(project);
      setEntriesCacheEntry(
        groupedEntriesCache,
        project.environmentName,
        projectEntries,
      );
      continue;
    }
    const baseEnvironmentKey = getProjectEnvironmentKey(project);

    const comments = await readEnvironmentComments(
      projectEntryItems,
      ignoreInvalidEnvironmentComments,
    );
    for (const [index, [entryName, testPath]] of projectEntryItems.entries()) {
      const comment = comments[index];
      const testEnvironment = comment
        ? applyEnvironmentComment(
            project.normalizedConfig.testEnvironment,
            comment,
          )
        : project.normalizedConfig.testEnvironment;
      const key = comment ? stableJson(testEnvironment) : baseEnvironmentKey;

      let group = groups.get(key);
      if (!group) {
        const config: NormalizedProjectConfig = {
          ...project.normalizedConfig,
          name: project.name,
          testEnvironment,
        };
        group = {
          config,
          entries: {},
          hasImplicitEntries: false,
        };
        groups.set(key, group);
      }

      if (comment) {
        group.environmentComment = comment;
      } else {
        group.hasImplicitEntries = true;
      }

      group.entries[entryName] = testPath;
    }

    const needsSplit = groups.size > 1 || !groups.has(baseEnvironmentKey);

    if (!needsSplit) {
      groupedProjects.push(project);
      setEntriesCacheEntry(
        groupedEntriesCache,
        project.environmentName,
        projectEntries,
      );
      continue;
    }

    changed = true;
    const sourceEnvironmentName = getSourceEnvironmentName(project);
    const sourceProjectName = getSourceProjectName(project);
    const baseTestEnvironment =
      project._environmentGroup?.baseTestEnvironment ??
      project.normalizedConfig.testEnvironment;
    const globalSetupEnvironmentKey = groups.has(baseEnvironmentKey)
      ? baseEnvironmentKey
      : groups.keys().next().value;
    for (const [key, group] of groups) {
      const isBaseEnvironment = key === baseEnvironmentKey;
      const { name: groupName, environmentName } = isBaseEnvironment
        ? { name: project.name, environmentName: project.environmentName }
        : allocateDerivedGroupName(project.name, reservedNames);

      group.config.name = groupName;

      groupedProjects.push({
        ...project,
        name: groupName,
        environmentName,
        _environmentGroup: {
          key,
          baseKey: baseEnvironmentKey,
          baseTestEnvironment,
          sourceEnvironmentName,
          sourceProjectName,
          hasImplicitEntries: group.hasImplicitEntries,
          environmentComment: group.hasImplicitEntries
            ? undefined
            : group.environmentComment,
        },
        normalizedConfig: group.config,
        _globalSetups:
          project._globalSetups || key !== globalSetupEnvironmentKey,
      });
      setEntriesCacheEntry(groupedEntriesCache, environmentName, {
        ...projectEntries,
        entries: group.entries,
      });
    }
  }

  return {
    entriesCache: groupedEntriesCache,
    projects: groupedProjects,
    changed,
  };
};
