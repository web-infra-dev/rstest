import type { LoadConfigResult } from '@rsbuild/core';
import {
  type CommonOptions,
  formatNoProjectsFoundError,
  mergeWithCLIOptions,
  resolveProjects,
} from '../../cli/init';
import {
  clonePlainConfig,
  resolveExtends,
  sanitizeRetryConfig,
} from '../../config';
import { formatEnvironmentName } from '../environment/environmentGroups';
import { getProjectLoader } from '../../projectLoader';
import type { Project, RstestConfig } from '../../types';
import { filterProjects, getAbsolutePath } from '../../utils';

export type ResolvedRunnerInputs = {
  result: LoadConfigResult<RstestConfig>;
  projects: Project[];
  cwd: string;
};

export function resolveRunnerOperationInputs({
  inputs,
  options,
}: {
  inputs: ResolvedRunnerInputs;
  options: CommonOptions;
}): ResolvedRunnerInputs {
  const config = mergeWithCLIOptions(
    clonePlainConfig(inputs.result.content),
    options,
  );
  config.root = config.root
    ? getAbsolutePath(inputs.cwd, config.root)
    : inputs.cwd;

  const projects = filterProjects(
    inputs.projects.map((project) => ({
      ...project,
      config: mergeWithCLIOptions(clonePlainConfig(project.config), options),
    })),
    options,
  );

  if (inputs.projects.length && !projects.length) {
    throw new Error(formatNoProjectsFoundError(config, options.project));
  }

  return {
    result: { ...inputs.result, content: config },
    projects,
    cwd: inputs.cwd,
  };
}

export async function resolveRunnerInputs({
  result,
  options,
  cwd,
}: {
  result: LoadConfigResult<RstestConfig>;
  options: CommonOptions;
  cwd: string;
}): Promise<ResolvedRunnerInputs> {
  // `clonePlainConfig` drops symbol keys, so read the loader first.
  const projectLoader = getProjectLoader(result.content);
  // Cloning must preserve exclude.override until defaults are applied.
  const config = await resolveExtends(clonePlainConfig(result.content), result);

  mergeWithCLIOptions(config, options);
  config.retry = sanitizeRetryConfig(config.retry);
  config.root = config.root ? getAbsolutePath(cwd, config.root) : cwd;

  const projects = await resolveProjects({
    config,
    root: config.root,
    options,
    projectLoader,
  });

  const names = new Set<string>();
  // Internal per-project state - test entries, setup files, virtual modules,
  // the build cache directory - is keyed by the environment name, which is the
  // project name with every character outside `[A-Za-z0-9-_$]` replaced by
  // `_`. Two names that differ only in those characters therefore share one
  // key, and the last project to be resolved wins it: the others silently run
  // its test files with its setup, and their own test files never run at all.
  const environmentNames = new Map<string, string>();
  for (const project of projects) {
    project.config.retry = sanitizeRetryConfig(project.config.retry);
    if (names.has(project.config.name!)) {
      const conflictProjects = projects.filter(
        (p) => p.config.name === project.config.name,
      );
      throw `Project name "${project.config.name}" is already used. Please ensure all projects have unique names.
Conflicting projects:
${conflictProjects.map((p) => `- ${p.configFilePath || p.config.root}`).join('\n')}`;
    }

    const environmentName = formatEnvironmentName(project.config.name!);
    const conflictName = environmentNames.get(environmentName);
    if (conflictName !== undefined) {
      const conflictProjects = projects.filter((p) =>
        [conflictName, project.config.name].includes(p.config.name),
      );
      throw `Project names "${conflictName}" and "${project.config.name}" are both used as "${environmentName}" internally, because every character outside [A-Za-z0-9-_$] is replaced by "_". Please ensure all project names stay unique once those characters are replaced.
Conflicting projects:
${conflictProjects.map((p) => `- ${p.configFilePath || p.config.root}`).join('\n')}`;
    }
    environmentNames.set(environmentName, project.config.name!);

    names.add(project.config.name!);
  }

  return { result: { ...result, content: config }, projects, cwd };
}
