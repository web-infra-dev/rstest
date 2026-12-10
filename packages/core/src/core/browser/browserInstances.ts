import { plainDeepMerge } from '../../config';
import type {
  BrowserExpectConfig,
  BrowserInstanceConfig,
  BrowserName,
  BrowserViewport,
  InternalProjectContext,
} from '../../types';
import { isPlainObject } from '../../utils';
import { BROWSER_NAMES, isBrowserName } from '../../utils/browserNames';

/**
 * A `browser.instances` item after defaults are merged: the shape this package
 * schedules and launches against.
 */
export type ResolvedBrowserInstance = {
  /**
   * Effective per-project instance name: `instance.name` when configured, else
   * `browserName`. Unique within a project.
   */
  instanceName: string;
  browserName: BrowserName;
  headless: boolean;
  viewport?: BrowserViewport;
  screenshotFailures: ProjectBrowserConfig['screenshotFailures'];
  expect?: BrowserExpectConfig;
  providerOptions: Record<string, unknown>;
};

type ProjectBrowserConfig =
  InternalProjectContext['normalizedConfig']['browser'];

const browserNameList = (): string =>
  BROWSER_NAMES.map((name) => `'${name}'`).join(', ');

const effectiveInstanceName = (instance: BrowserInstanceConfig): string =>
  instance.name ?? instance.browserName;

const resolveConfiguredInstanceName = (
  name: unknown,
  browserName: BrowserName,
): string => {
  if (name === undefined) {
    return browserName;
  }
  if (typeof name !== 'string') {
    throw new Error(
      `Browser instance \`name\` must be a non-empty string. Received: ${JSON.stringify(name)}.`,
    );
  }
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new Error(
      `Browser instance \`name\` must be a non-empty string. Received: ${JSON.stringify(name)}.`,
    );
  }
  if (trimmed !== name) {
    throw new Error(
      `Browser instance \`name\` must not have leading or trailing whitespace. Received: ${JSON.stringify(name)}.`,
    );
  }
  if (name.includes(',')) {
    throw new Error(
      `Browser instance \`name\` must not contain commas (','). Received: ${JSON.stringify(name)}.`,
    );
  }
  if (isBrowserName(name) && name !== browserName) {
    throw new Error(
      `Browser instance \`name\` ${JSON.stringify(name)} conflicts with another browser name. Omit \`name\` to use '${browserName}', or choose a custom name that is not another browser (${browserNameList()}).`,
    );
  }
  return name;
};

/**
 * The project's configured instances, shape-checked: raw `browser.instances`,
 * else the default Chromium instance.
 */
const configuredInstancesOf = (
  browser: ProjectBrowserConfig,
): BrowserInstanceConfig[] => {
  const { instances } = browser;
  if (instances === undefined) {
    return [{ browserName: 'chromium' }];
  }
  if (!Array.isArray(instances)) {
    throw new Error(
      `\`browser.instances\` must be an array of objects, e.g. \`[{ browserName: 'chromium' }]\`. Received: ${JSON.stringify(instances)}.`,
    );
  }
  if (instances.length === 0) {
    throw new Error(
      '`browser.instances` must not be empty. Remove the option to run the default Chromium.',
    );
  }
  const seen = new Set<string>();
  for (const item of instances as unknown[]) {
    if (typeof item === 'string') {
      throw new Error(
        `Browser instance must be an object, not a string. Use \`{ browserName: ${JSON.stringify(item)} }\` instead of ${JSON.stringify(item)} in \`browser.instances\`.`,
      );
    }
    const entry =
      typeof item === 'object' && item !== null
        ? (item as {
            name?: unknown;
            browserName?: unknown;
            providerOptions?: unknown;
          })
        : undefined;
    if (
      !entry ||
      typeof entry.browserName !== 'string' ||
      !isBrowserName(entry.browserName)
    ) {
      throw new Error(
        `Browser instance must be an object with a \`browserName\` field of ${browserNameList()}. Received: ${JSON.stringify(item)}.`,
      );
    }
    const { browserName, providerOptions } = entry;
    const instanceName = resolveConfiguredInstanceName(entry.name, browserName);
    if (seen.has(instanceName)) {
      const hint =
        instanceName === browserName
          ? ` Set a distinct \`name\` on instances that share \`browserName: '${browserName}'\`.`
          : '';
      throw new Error(
        `Browser instance name '${instanceName}' appears twice in \`browser.instances\`: each instance in a project must have a unique name.${hint}`,
      );
    }
    if (providerOptions !== undefined && !isPlainObject(providerOptions)) {
      throw new Error(
        `Browser instance '${instanceName}' \`providerOptions\` must be a plain object.`,
      );
    }
    seen.add(instanceName);
  }
  return instances;
};

const dedupeCliInstances = (cliInstances: readonly string[]): Set<string> => {
  const seen = new Set<string>();
  for (const name of cliInstances) {
    if (seen.has(name)) {
      throw new Error(
        `Browser instance '${name}' appears twice in \`--browser.instances\`: list each name at most once.`,
      );
    }
    seen.add(name);
  }
  return seen;
};

/**
 * CLI selection against the configured instances. `--browser.instances` only
 * filters (an instance is never created from a name), matching either the
 * effective instance name (`name ?? browserName`) or `browserName`.
 */
const selectCliInstances = (
  browser: ProjectBrowserConfig,
  configured: BrowserInstanceConfig[],
): BrowserInstanceConfig[] => {
  const { cliInstances } = browser;
  if (cliInstances === undefined) {
    return configured;
  }
  const filters = dedupeCliInstances(cliInstances);
  return configured.filter(
    (item) =>
      filters.has(effectiveInstanceName(item)) || filters.has(item.browserName),
  );
};

/**
 * Overrides per instance field: an instance field set wins, then the
 * project-level default. `expect` and `providerOptions` merge via
 * {@link plainDeepMerge} so nested plain-object overrides (such as
 * `launch.channel` or `context.locale`) keep sibling defaults while arrays,
 * functions, and class instances replace as leaves.
 */
const resolveInstance = (
  instance: BrowserInstanceConfig,
  defaults: ProjectBrowserConfig,
): ResolvedBrowserInstance => ({
  instanceName: effectiveInstanceName(instance),
  browserName: instance.browserName,
  headless: instance.headless ?? defaults.headless,
  screenshotFailures:
    instance.screenshotFailures ?? defaults.screenshotFailures,
  viewport: instance.viewport ?? defaults.viewport,
  expect:
    defaults.expect && instance.expect
      ? plainDeepMerge(defaults.expect, instance.expect)
      : (instance.expect ?? defaults.expect),
  providerOptions: plainDeepMerge(
    defaults.providerOptions,
    instance.providerOptions ?? {},
  ),
});

/**
 * One `(project, instance)` pair of a browser project. Everything outside
 * `@rstest/browser` sees an instance as a plain project named {@link name}:
 * reporters, the event sink, task ids and blob keys never carry a browser.
 */
export type BrowserInstance = ResolvedBrowserInstance & {
  /**
   * The project name the instance reports under: the project's own name when
   * it configures one unnamed instance, `<project> (<instanceName>)` when it
   * configures several instances or sets a custom `name` — even if
   * `--browser.instances` narrows the run to one.
   */
  name: string;
};

/**
 * The only place a project's browser instances are resolved: raw
 * `browser.instances` / CLI selection (stored untouched by config
 * normalization) → one instance per entry with the project-level defaults
 * merged. A CLI selection that matches none of the project's instances yields
 * an empty list: see {@link selectCliInstanceProjects}. Shape errors throw
 * here; browser validation calls it for every browser project, so they surface
 * before any test or browser launch.
 */
export const resolveBrowserInstances = (
  project: Pick<InternalProjectContext, 'name' | 'normalizedConfig'>,
): BrowserInstance[] => {
  const { browser } = project.normalizedConfig;
  const configured = configuredInstancesOf(browser);
  const qualifyName =
    configured.length > 1 || configured[0]?.name !== undefined;
  const resolved = selectCliInstances(browser, configured).map((instance) =>
    resolveInstance(instance, browser),
  );
  return resolved.map((instance) => ({
    ...instance,
    name: qualifyName
      ? `${project.name} (${instance.instanceName})`
      : project.name,
  }));
};

/**
 * The project names a run reports under, each paired with the project whose
 * config it uses: a node project reports as itself, a browser project as each
 * of its {@link BrowserInstance}s.
 */
export const getReportedProjects = (
  projects: readonly InternalProjectContext[],
): { name: string; project: InternalProjectContext }[] =>
  projects.flatMap((project) =>
    project.normalizedConfig.browser.enabled
      ? resolveBrowserInstances(project).map(({ name }) => ({ name, project }))
      : [{ name: project.name, project }],
  );

/**
 * Applies `--browser.instances` at the project level, like `--project`: a
 * browser project with no matching instance is dropped from the run, node
 * projects are untouched. A filter that matches no instance in any selected
 * browser project is an error naming the configured instances per project.
 */
export const selectCliInstanceProjects = <
  P extends Pick<InternalProjectContext, 'name' | 'normalizedConfig'>,
>(
  projects: P[],
): P[] => {
  const browserProjects = projects.filter(
    (project) => project.normalizedConfig.browser.enabled,
  );
  const cliInstances = browserProjects.find(
    (project) => project.normalizedConfig.browser.cliInstances !== undefined,
  )?.normalizedConfig.browser.cliInstances;
  if (!cliInstances) {
    return projects;
  }

  dedupeCliInstances(cliInstances);
  const configured = browserProjects.map((project) => ({
    project,
    instances: configuredInstancesOf(project.normalizedConfig.browser),
  }));
  for (const filter of cliInstances) {
    if (
      !configured.some(({ instances }) =>
        instances.some(
          (instance) =>
            effectiveInstanceName(instance) === filter ||
            instance.browserName === filter,
        ),
      )
    ) {
      const perProject = configured
        .map(({ project, instances }) => {
          const labels = instances.map((instance) =>
            instance.name && instance.name !== instance.browserName
              ? `${instance.name} (${instance.browserName})`
              : instance.browserName,
          );
          return `${JSON.stringify(project.name)}: ${labels.join(', ')}`;
        })
        .join('; ');
      throw new Error(
        `Browser instance ${JSON.stringify(filter)} from \`--browser.instances\` is not configured by any selected browser project. Configured instances per project: ${perProject}.`,
      );
    }
  }

  return projects.filter(
    (project) =>
      !project.normalizedConfig.browser.enabled ||
      resolveBrowserInstances(project).length > 0,
  );
};
