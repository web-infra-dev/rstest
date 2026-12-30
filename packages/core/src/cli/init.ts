import { existsSync, readFileSync, statSync } from 'node:fs';
import type { LoadConfigResult } from '@rsbuild/core';
import { basename, dirname, resolve } from 'pathe';
import { type GlobOptions, glob, isDynamicPattern } from 'tinyglobby';
import type { CreateRstestOptions, RunOptions } from '../api/types';
import {
  loadConfig,
  mergeForceRerunTriggers,
  plainDeepMerge,
  resolveExtends,
  selectTestEnvironment,
} from '../config';
import type { LoadProjectConfig } from '../projectLoader';
import type {
  InternalResolvedRstestConfig,
  Project,
  RstestConfig,
} from '../types';
import {
  castArray,
  color,
  determineAgent,
  formatRootStr,
  getAbsolutePath,
  isPlainObject,
  logger,
  toError,
} from '../utils';
import { isRegExp } from '../utils/regexpWireFormat';

// Widen selected RunOptions leaves with `| string` for raw `cac` CLI values
// (single-value flags and `--flag=true/false` strings) without re-declaring their types.
type WithCliString<T, K extends keyof T> = {
  [P in keyof T]: P extends K ? T[P] | string : T[P];
};

type RunPool = NonNullable<RunOptions['pool']>;
type RunCoverage = NonNullable<RunOptions['coverage']>;
type RunRetry = NonNullable<RunOptions['retry']>;

export type CommonOptions = WithCliString<
  Omit<RunOptions, 'filters' | 'pool' | 'coverage' | 'retry'>,
  'allowOnly'
> & {
  root?: RstestConfig['root'];
  config?: string;
  configLoader?: CreateRstestOptions['configLoader'];
  teardownTimeout?: RstestConfig['teardownTimeout'];
  retry?:
    | Extract<RunRetry, number>
    | string
    | WithCliString<Exclude<RunRetry, number>, 'count' | 'delay' | 'condition'>;
  pool?:
    | Extract<RunPool, string>
    | WithCliString<Exclude<RunPool, string>, 'execArgv'>;
  coverage?:
    | boolean
    | WithCliString<
        Exclude<RunCoverage, boolean>,
        | 'enabled'
        | 'include'
        | 'exclude'
        | 'reporters'
        | 'reportOnFailure'
        | 'clean'
      >;
};

export const loadCliConfig = (
  options: CommonOptions,
  cwd: string,
): ReturnType<typeof loadConfig> =>
  loadConfig({
    cwd: options.root ? getAbsolutePath(cwd, options.root) : cwd,
    path: options.config,
    configLoader: options.configLoader,
  });

function coerceCliBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'string') {
    if (value === 'true') {
      return true;
    }
    if (value === 'false') {
      return false;
    }
  }

  return undefined;
}

const normalizeBooleanLikeCliValue = (
  value: boolean | string,
): boolean | string => coerceCliBoolean(value) ?? value;

/**
 * Generic list parsing for the browser names handed in through CLI/API browser
 * options: values may be comma-separated and the flags may be repeated. The
 * names are not validated here; `@rstest/browser` owns that.
 */
const toCliBrowserNames = (values: string | string[] | undefined): string[] => {
  const names = castArray(values)
    .flatMap((value) => String(value).split(','))
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) {
    throw new Error(
      '`--browser.instances` needs at least one instance or browser name.',
    );
  }
  return names;
};

const parseNonNegativeRetryNumber = (value: unknown, flag: string): number => {
  const raw = Array.isArray(value) ? value.at(-1) : value;
  let num = Number.NaN;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    num = Number(raw);
  }
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(
      `Invalid ${flag} option: ${String(raw)}. Expected a non-negative number.`,
    );
  }
  return num;
};

const parseRetryCondition = (value: unknown): RegExp => {
  const raw = Array.isArray(value) ? value.at(-1) : value;
  if (isRegExp(raw)) {
    return raw;
  }
  if (typeof raw === 'function') {
    // Pass through to `sanitizeRetryConfig` so config normalization logs the
    // Vitest-aligned warning and drops `condition` instead of throwing.
    return raw as unknown as RegExp;
  }
  if (typeof raw === 'string' || typeof raw === 'number') {
    const pattern = String(raw);
    try {
      return new RegExp(pattern, 'i');
    } catch (error) {
      throw new Error(
        `Invalid --retry.condition pattern: ${pattern}. ${toError(error).message}`,
        { cause: error },
      );
    }
  }
  throw new Error(
    `Invalid --retry.condition option: ${String(raw)}. Expected a regular expression pattern.`,
  );
};

export function mergeWithCLIOptions(
  config: InternalResolvedRstestConfig,
  options: CommonOptions,
): InternalResolvedRstestConfig {
  const keys: (keyof CommonOptions & keyof RstestConfig)[] = [
    'root',
    'globals',
    'isolate',
    'passWithNoTests',
    'onlyFailures',
    'silent',
    'update',
    'testNamePattern',
    'testTimeout',
    'hookTimeout',
    'clearMocks',
    'resetMocks',
    'restoreMocks',
    'unstubEnvs',
    'unstubGlobals',
    'repeats',
    'slowTestThreshold',
    'maxConcurrency',
    'printConsoleTrace',
    'disableConsoleIntercept',
    'hideSkippedTests',
    'hideSkippedTestFiles',
    'logHeapUsage',
    'detectAsyncLeaks',
    'includeTaskLocation',
    'federation',
  ];
  for (const key of keys) {
    if (options[key] !== undefined) {
      (config[key] as any) = options[key];
    }
  }

  if (options.testEnvironment !== undefined) {
    config.testEnvironment = selectTestEnvironment(
      config.testEnvironment,
      options.testEnvironment,
    );
  }

  const allowOnly = coerceCliBoolean(options.allowOnly);
  if (allowOnly !== undefined) {
    config.allowOnly = allowOnly;
  }

  if (
    options.changed !== undefined &&
    options.changed !== false &&
    options.passWithNoTests === undefined
  ) {
    config.passWithNoTests ??= true;
  }

  if (options.reporters) {
    config.reporters = castArray(options.reporters) as typeof config.reporters;
  }

  // `shard` is CLI-only (`--shard`). Discard any value carried by the loaded
  // config so sharding can never take effect without the flag, then populate
  // it solely from the CLI option below.
  if (config.shard) {
    logger.warn(
      'The `shard` config field is no longer supported and is ignored. Use the `--shard <index>/<count>` CLI flag instead.',
    );
    config.shard = undefined;
  }

  if (options.shard) {
    const [index, count] = options.shard.split('/').map(Number);
    if (
      !index ||
      !count ||
      !Number.isInteger(index) ||
      !Number.isInteger(count) ||
      index < 1 ||
      index > count
    ) {
      throw new Error(
        `Invalid shard option: ${options.shard}. It must use positive integers in the format <index>/<count> and be 1-based.`,
      );
    }
    config.shard = {
      index,
      count,
    };
  }

  if (
    options.bail !== undefined &&
    (typeof options.bail === 'number' || typeof options.bail === 'boolean')
  ) {
    config.bail = Number(options.bail);
  }

  if (options.coverage !== undefined) {
    config.coverage ??= {};
    if (typeof options.coverage === 'boolean') {
      config.coverage.enabled = options.coverage;
    } else {
      let changed: boolean | string | undefined;
      let shouldEnableCoverage = false;
      const coverageEnabled = coerceCliBoolean(options.coverage.enabled);
      if (coverageEnabled !== undefined) {
        config.coverage.enabled = coverageEnabled;
      }
      if (options.coverage.allowExternal !== undefined) {
        config.coverage.allowExternal = options.coverage.allowExternal;
        shouldEnableCoverage = true;
      }
      if (options.coverage.provider !== undefined) {
        config.coverage.provider = options.coverage.provider;
        shouldEnableCoverage = true;
      }
      if (options.coverage.include !== undefined) {
        config.coverage.include = castArray(options.coverage.include);
        shouldEnableCoverage = true;
      }
      // CLI --coverage.exclude appends while --coverage.include replaces; keep this intentional asymmetry (pinned by tests/cli/init.test.ts).
      if (options.coverage.exclude !== undefined) {
        config.coverage.exclude = [
          ...(config.coverage.exclude || []),
          ...castArray(options.coverage.exclude),
        ];
        shouldEnableCoverage = true;
      }
      if (options.coverage.reporters !== undefined) {
        config.coverage.reporters = castArray(options.coverage.reporters);
        shouldEnableCoverage = true;
      }
      if (options.coverage.reportsDirectory !== undefined) {
        config.coverage.reportsDirectory = options.coverage.reportsDirectory;
        shouldEnableCoverage = true;
      }
      if (options.coverage.reportOnFailure !== undefined) {
        const reportOnFailure = coerceCliBoolean(
          options.coverage.reportOnFailure,
        );
        if (reportOnFailure !== undefined) {
          config.coverage.reportOnFailure = reportOnFailure;
          shouldEnableCoverage = true;
        }
      }
      if (options.coverage.clean !== undefined) {
        const clean = coerceCliBoolean(options.coverage.clean);
        if (clean !== undefined) {
          config.coverage.clean = clean;
          shouldEnableCoverage = true;
        }
      }
      if (options.coverage.changed !== undefined) {
        changed = normalizeBooleanLikeCliValue(options.coverage.changed);
        config.coverage.changed = changed;
        shouldEnableCoverage ||= changed !== false;
      }

      if (
        coverageEnabled === undefined &&
        options.coverage.enabled === undefined &&
        shouldEnableCoverage
      ) {
        config.coverage.enabled = true;
      }
    }
  }

  if (options.exclude) {
    config.exclude = castArray(options.exclude);
  }

  if (options.include) {
    config.include = castArray(options.include);
  }

  if (options.source?.tsconfigPath !== undefined) {
    config.source ??= {};
    config.source.tsconfigPath = options.source.tsconfigPath;
  }

  if (options.dev?.writeToDisk !== undefined) {
    config.dev ??= {};
    config.dev.writeToDisk = options.dev.writeToDisk;
  }

  if (options.output !== undefined) {
    config.output ??= {};
    if (options.output.emitAssets !== undefined) {
      config.output.emitAssets = options.output.emitAssets;
    }
    if (options.output.cleanDistPath !== undefined) {
      config.output.cleanDistPath = options.output.cleanDistPath;
    }
    if (options.output.module !== undefined) {
      config.output.module = options.output.module;
    }
  }

  if (options.browser !== undefined) {
    config.browser ??= { provider: 'playwright' };
    // Handle --browser as shorthand for --browser.enabled
    if (typeof options.browser === 'boolean') {
      config.browser.enabled = options.browser;
    } else {
      const browserEnabled = coerceCliBoolean(options.browser.enabled);
      if (browserEnabled !== undefined) {
        config.browser.enabled = browserEnabled;
      }
      // Raw selection; `resolveBrowserInstances` filters this layer's
      // configured instances by it.
      if (options.browser.instances !== undefined) {
        config.browser.cliInstances = toCliBrowserNames(
          options.browser.instances,
        );
      }
      if (options.browser.headless !== undefined) {
        config.browser.headless = options.browser.headless;
      }
      const { screenshotFailures } = options.browser;
      if (typeof screenshotFailures === 'object') {
        const configured = config.browser.screenshotFailures;
        const policy = typeof configured === 'object' ? { ...configured } : {};
        if (screenshotFailures.clean !== undefined) {
          const { clean } = screenshotFailures;
          policy.clean = Array.isArray(clean) ? clean.at(-1) : clean;
        }
        config.browser.screenshotFailures = policy;
      } else if (screenshotFailures !== undefined) {
        config.browser.screenshotFailures =
          coerceCliBoolean(screenshotFailures);
      }
      if (options.browser.viewport !== undefined) {
        config.browser.viewport = options.browser.viewport;
      }
      if (options.browser.port !== undefined) {
        config.browser.port = Number(options.browser.port);
      }
      if (options.browser.strictPort !== undefined) {
        config.browser.strictPort = options.browser.strictPort;
      }
      if (options.browser.providerOptions !== undefined) {
        // Deep-merge so a CLI leaf override keeps unrelated config keys (e.g.
        // config `providerOptions.context`); see plainDeepMerge.
        config.browser.providerOptions = plainDeepMerge(
          config.browser.providerOptions ?? {},
          options.browser.providerOptions,
        );
      }
    }
  }

  if (options.retry !== undefined) {
    const retryFromCli = options.retry;
    if (
      typeof retryFromCli === 'number' ||
      typeof retryFromCli === 'string' ||
      Array.isArray(retryFromCli)
    ) {
      config.retry = parseNonNegativeRetryNumber(retryFromCli, '--retry');
    } else if (isPlainObject(retryFromCli)) {
      const base: { count?: number; delay?: number; condition?: RegExp } = {};
      if (typeof config.retry === 'number') {
        base.count = config.retry;
      } else if (isPlainObject(config.retry)) {
        Object.assign(base, config.retry);
      }
      if (retryFromCli.count !== undefined) {
        base.count = parseNonNegativeRetryNumber(
          retryFromCli.count,
          '--retry.count',
        );
      }
      if (retryFromCli.delay !== undefined) {
        base.delay = parseNonNegativeRetryNumber(
          retryFromCli.delay,
          '--retry.delay',
        );
      }
      if (retryFromCli.condition !== undefined) {
        base.condition = parseRetryCondition(retryFromCli.condition);
      }
      config.retry = base;
    } else {
      throw new Error(
        `Invalid --retry option: ${String(retryFromCli)}. Expected a non-negative number or retry options object.`,
      );
    }
  }

  if (options.pool !== undefined) {
    const poolFromCli = options.pool;

    if (typeof poolFromCli === 'string') {
      if (typeof config.pool === 'string') {
        config.pool = { type: config.pool };
      }

      config.pool ??= {};
      if (typeof config.pool !== 'object') {
        config.pool = {};
      }

      const pool = config.pool;
      pool.type = poolFromCli;
    } else {
      if (typeof config.pool === 'string') {
        config.pool = { type: config.pool };
      }

      config.pool ??= {};
      if (typeof config.pool !== 'object') {
        config.pool = {};
      }

      const pool = config.pool;

      if (poolFromCli.type !== undefined) {
        pool.type = poolFromCli.type;
      }

      if (poolFromCli.maxWorkers !== undefined) {
        pool.maxWorkers = poolFromCli.maxWorkers as any;
      }

      if (poolFromCli.memoryLimit !== undefined) {
        pool.memoryLimit = poolFromCli.memoryLimit;
      }

      if (poolFromCli.execArgv !== undefined) {
        pool.execArgv = castArray(poolFromCli.execArgv);
      }
    }
  }

  return config;
}

async function resolveConfig(
  options: CommonOptions & { cwd: string },
  projectLoader: LoadProjectConfig | undefined,
): Promise<LoadConfigResult<InternalResolvedRstestConfig>> {
  let result: LoadConfigResult<InternalResolvedRstestConfig>;
  if (projectLoader) {
    // Glob results for directories end with `/`, so normalize with `resolve()`.
    const dirPath = resolve(options.cwd);
    const loaded = (await projectLoader(
      options.config
        ? { dirPath, filePath: resolve(options.cwd, options.config) }
        : { dirPath },
    )) ?? { content: {}, filePath: null, dependencies: [] };
    const dependencies = [...(loaded.dependencies ?? [])];
    result = {
      content: await resolveExtends(
        { ...loaded.content },
        { filePath: loaded.filePath, dependencies },
      ),
      filePath: loaded.filePath,
      dependencies,
    };
  } else {
    result = await loadConfig({
      cwd: options.cwd,
      path: options.config,
      configLoader: options.configLoader,
    });
  }

  mergeWithCLIOptions(result.content, options);
  result.content.root ||= options.cwd;
  return result;
}

export const formatNoProjectsFoundError = (
  config: Pick<RstestConfig, 'projects'>,
  projectFilter?: CommonOptions['project'],
): string => {
  let message = `No projects found, please make sure you have at least one valid project.
${color.gray('projects:')} ${JSON.stringify(config.projects, null, 2)}`;

  if (projectFilter) {
    message += `\n${color.gray('projectName filter:')} ${JSON.stringify(projectFilter, null, 2)}`;
  }

  return message;
};

export async function resolveProjects({
  config,
  root,
  options,
  projectLoader,
}: {
  config: RstestConfig;
  root: string;
  options: CommonOptions;
  projectLoader?: LoadProjectConfig;
}): Promise<Project[]> {
  if (!config.projects) {
    return [];
  }

  const getDefaultProjectName = (dir: string) => {
    const pkgJsonPath = resolve(dir, 'package.json');
    const name = existsSync(pkgJsonPath)
      ? JSON.parse(readFileSync(pkgJsonPath, 'utf-8')).name
      : '';

    if (typeof name !== 'string' || !name) {
      return basename(dir);
    }
    return name;
  };

  const globProjects = async (patterns: string[], root: string) => {
    const globOptions: GlobOptions = {
      absolute: true,
      dot: true,
      onlyFiles: false,
      cwd: root,
      expandDirectories: false,
      ignore: ['**/node_modules/**', '**/.DS_Store'],
    };

    return glob(patterns, globOptions);
  };

  const resolvedProjectPaths = new Set<string>();

  const getProjects = async (rstestConfig: RstestConfig, root: string) => {
    const projectPaths: string[] = [];
    const projectPatterns: string[] = [];
    const inlineProjectConfigPromises: Promise<
      | LoadConfigResult<InternalResolvedRstestConfig>
      | {
          error: unknown;
        }
    >[] = [];

    for (const p of rstestConfig.projects || []) {
      if (typeof p === 'object') {
        const projectRoot = p.root ? formatRootStr(p.root, root) : root;

        inlineProjectConfigPromises.push(
          resolveExtends({ ...p }).then(
            (projectConfig) => ({
              content: mergeWithCLIOptions(
                {
                  root: projectRoot,
                  ...projectConfig,
                  name: p.name ? p.name : getDefaultProjectName(projectRoot),
                },
                options,
              ),
              filePath: null,
              dependencies: [],
            }),
            (error) => ({ error }),
          ),
        );
        continue;
      }

      const projectStr = formatRootStr(p, root);

      if (isDynamicPattern(projectStr)) {
        projectPatterns.push(projectStr);
      } else {
        const absolutePath = getAbsolutePath(root, projectStr);

        if (!existsSync(absolutePath)) {
          throw `Can't resolve project "${p}", please make sure "${p}" is a existing file or a directory.`;
        }
        projectPaths.push(absolutePath);
      }
    }

    const [inlineProjectConfigResults, globbedProjectPaths] = await Promise.all(
      [
        Promise.all(inlineProjectConfigPromises),
        globProjects(projectPatterns, root),
      ],
    );

    const projectConfigs = inlineProjectConfigResults.map((result) => {
      if ('error' in result) {
        throw result.error;
      }

      return result;
    });

    projectPaths.push(...globbedProjectPaths);

    const projects: LoadConfigResult<InternalResolvedRstestConfig>[] = [];

    await Promise.all(
      projectPaths.map(async (project) => {
        const isDirectory = statSync(project).isDirectory();
        const projectRoot = isDirectory ? project : dirname(project);
        const result = await resolveConfig(
          {
            ...options,
            config: isDirectory ? undefined : project,
            cwd: projectRoot,
          },
          projectLoader,
        );

        if (result.filePath) {
          if (resolvedProjectPaths.has(result.filePath)) {
            return;
          }
          resolvedProjectPaths.add(result.filePath);
        }

        const config = result.content;
        config.name ??= getDefaultProjectName(projectRoot);

        if (config.projects?.length) {
          const childProjects = await getProjects(config, projectRoot);
          const parentFiles = result.filePath
            ? [...result.dependencies, result.filePath]
            : result.dependencies;
          // Expand `<rootDir>` against the parent before leaves resolve it.
          const parentTriggers = config.forceRerunTriggers?.map((trigger) =>
            formatRootStr(trigger, config.root ?? projectRoot),
          );
          for (const child of childProjects) {
            child.dependencies.push(...parentFiles);
            if (parentTriggers?.length) {
              child.content.forceRerunTriggers = mergeForceRerunTriggers(
                child.content.forceRerunTriggers,
                parentTriggers,
              );
            }
          }
          projects.push(...childProjects);
        } else {
          projects.push(result);
        }
      }),
    );

    return projects.concat(projectConfigs);
  };

  const declaredProjects = await getProjects(config, root);

  if (!declaredProjects.length) {
    throw formatNoProjectsFoundError(config);
  }

  return declaredProjects.map((result) => ({
    config: result.content,
    configFilePath: result.filePath ?? undefined,
    configFileDependencies: result.dependencies,
  }));
}

export function applyAgentReporterDefault(
  config: RstestConfig,
  options: CommonOptions,
): void {
  if (
    determineAgent().isAgent &&
    !options.reporters &&
    config.reporters == null
  ) {
    config.reporters = ['md'];
  }
}
