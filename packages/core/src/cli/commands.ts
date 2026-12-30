import cac, { type CAC, type Command } from 'cac';
import { relative } from 'pathe';
import type { RstestWatcher, RunOptions } from '../api/types';
import type { RstestConfig } from '../types';
import {
  bgColor,
  color,
  determineAgent,
  filterProjects,
  formatError,
  getAbsolutePath,
  isTTY,
} from '../utils';
import { flushOutputStreams, logger } from '../utils/logger';
import { isRelatedRun } from '../core/execution/buildRunner';
import type { PackageInstallerConfirm } from '../utils/packageInstaller';
import { setHostExitCode } from './exitCode';
import type { CommonOptions } from './init';
import { renderListTests, type ListCommandOptions } from './listRenderer';
import { setCliColor, shouldOmitCliBanner, showRstest } from './prepare';

let cliPrompts: Promise<typeof import('@clack/prompts')> | undefined;
const cliPackageInstallerConfirm: PackageInstallerConfirm = async (options) => {
  const { confirm, isCancel } = await (cliPrompts ??= import('@clack/prompts'));
  const result = await confirm(options);
  return isCancel(result) ? false : result === true;
};

const cliHostRuntime = () => ({
  packageInstallerConfirm: isTTY('stdin')
    ? cliPackageInstallerConfirm
    : undefined,
  onExitCodeChange: setHostExitCode,
  onFatalWatchFailure: handleUnexpectedExit,
});

type OptionConfig = {
  default?: string;
};

type OptionDefinition = readonly [
  rawName: string,
  description: string,
  config?: OptionConfig,
];

const coverageOptionDefinitions: OptionDefinition[] = [
  ['--coverage.enabled', 'Enable code coverage collection'],
  [
    '--coverage.provider <provider>',
    'Coverage provider to use (istanbul | v8)',
  ],
  [
    '--coverage.reporters <reporter>',
    'Coverage reporter to use (repeat the flag for multiple reporters)',
  ],
  [
    '--coverage.changed [commit]',
    'Collect coverage only for changed files, optionally since a commit',
  ],
  ['--coverage.include <pattern>', 'Include files for coverage collection'],
  ['--coverage.exclude <pattern>', 'Exclude files from coverage collection'],
  ['--coverage.reportsDirectory <dir>', 'Directory to store coverage reports'],
  [
    '--coverage.reportOnFailure',
    'Generate coverage reports even when tests fail',
  ],
  ['--coverage.clean', 'Clean the coverage directory before writing reports'],
  [
    '--coverage.allowExternal',
    'Collect coverage for files outside the project root directory',
  ],
];

const screenshotFlag = '--browser.screenshotFailures';
const screenshotCleanFlag = `${screenshotFlag}.clean`;

const runtimeOptionDefinitions: OptionDefinition[] = [
  [
    '-c, --config <config>',
    'Specify the configuration file, can be a relative or absolute path',
  ],
  [
    '--config-loader <loader>',
    'Specify the loader to load the config file (auto | jiti | native)',
    { default: 'auto' },
  ],
  [
    '-r, --root <root>',
    'Specify the project root directory, can be an absolute path or a path relative to cwd',
  ],
  [
    '--related, --findRelatedTests',
    'Treat positional arguments as source file paths and run only related tests',
  ],
  [
    '--changed [commit]',
    'Run tests related to changed files in the current Git repository, optionally since a commit',
  ],
  ['--globals', 'Provide global APIs'],
  ['--isolate', 'Run tests in an isolated environment'],
  ['--include <include>', 'Match test files'],
  ['--exclude <exclude>', 'Exclude files from test'],
  ['-u, --update', 'Update snapshot files'],
  ['--coverage', 'Enable code coverage collection'],
  ...coverageOptionDefinitions,
  [
    '--project <name>',
    'Run only projects that match the name, can be a full name or wildcards pattern',
  ],
  [
    '--passWithNoTests',
    'Allows the test suite to pass when no files are found',
  ],
  [
    '--allowOnly',
    'Allow tests and suites that are marked as only (default: false in CI)',
  ],
  [
    '--silent [value]',
    'Silence intercepted test console output (true | false | passed-only)',
  ],
  [
    '--printConsoleTrace',
    'Print console traces when calling any console method',
  ],
  ['--disableConsoleIntercept', 'Disable console intercept'],
  ['--logHeapUsage', 'Log heap usage after each test'],
  ['--detectAsyncLeaks', 'Detect async resources that leak after tests finish'],
  [
    '--trace',
    'Dump a Perfetto-compatible performance trace JSON file, plus a ranked markdown timing summary printed to the terminal and written next to it',
  ],
  [
    '--slowTestThreshold <value>',
    'The number of milliseconds after which a test or suite is considered slow',
  ],
  ['--reporters, --reporter <name>', 'Specify the reporter(s) to use'],
  [
    '-t, --testNamePattern <value>',
    'Run only tests with a name that matches the regex',
  ],
  ['--testEnvironment <name>', 'The environment that will be used for testing'],
  ['--testTimeout <value>', 'Timeout of a test in milliseconds'],
  ['--hookTimeout <value>', 'Timeout of hook in milliseconds'],
  [
    '--teardownTimeout <value>',
    'Time in milliseconds to wait for the process to exit after the run finishes; 0 exits immediately, Infinity never forces the exit',
  ],
  ['--hideSkippedTests', 'Hide skipped tests from the output'],
  ['--hideSkippedTestFiles', 'Hide skipped test files from the output'],
  ['--retry <times>', 'Number of times to retry a test if it fails'],
  ['--retry.count <times>', 'Number of times to retry a test if it fails'],
  ['--retry.delay <ms>', 'Delay in milliseconds between retry attempts'],
  [
    '--retry.condition <pattern>',
    'RegExp pattern to match error messages that should trigger a retry',
  ],
  [
    '--repeats <repeats>',
    'Number of additional runs for each individual test, not the file or suite',
  ],
  [
    '--bail [number]',
    'Stop running tests after n failures. Set to 0 to run all tests regardless of failures',
  ],
  [
    '-f, --onlyFailures',
    'Run only the test files that failed in the previous run',
  ],
  [
    '--shard <index/count>',
    'Split tests into several shards. This is useful for running tests in parallel on multiple machines.',
  ],
  ['--maxConcurrency <value>', 'Maximum number of concurrent tests'],
  [
    '--clearMocks',
    'Automatically clear mock calls, instances, contexts and results before every test',
  ],
  ['--resetMocks', 'Automatically reset mock state before every test'],
  [
    '--restoreMocks',
    'Automatically restore spied object methods before every test',
  ],
  ['--browser', 'Run tests in browser mode'],
  ['--browser.enabled', 'Run tests in browser mode'],
  [
    '--browser.instances <name>',
    'Run only the configured browser instances matching these instance names or browserName values (chromium, firefox, webkit) — comma-separated and/or repeat the flag (default: all configured instances)',
  ],
  [
    '--browser.headless',
    'Run browser in headless mode (default: true in CI, AI agents, or Linux without a display)',
  ],
  [screenshotFlag, 'Save a screenshot when a browser test fails'],
  [
    screenshotCleanFlag,
    'Save failure screenshots and clean previous screenshots for the file before reruns (false keeps them)',
  ],
  ['--browser.port <port>', 'Port for the browser mode dev server'],
  ['--browser.strictPort', 'Exit if the specified port is already in use'],
  ['--browser.providerOptions.*', 'Provider-specific browser options'],
  [
    '--unstubGlobals',
    'Restores all global variables that were changed with `rstest.stubGlobal` before every test',
  ],
  [
    '--unstubEnvs',
    'Restores all runtime env values that were changed with `rstest.stubEnv` before every test',
  ],
  [
    '--includeTaskLocation',
    'Collect test and suite locations. This might increase the running time.',
  ],
  ['--federation', 'Enable Module Federation compatibility mode'],
  ['--source.*', 'Internal parser helper for source.* options'],
  ['--source.tsconfigPath <path>', 'Path to the tsconfig.json file'],
  ['--dev.*', 'Internal parser helper for dev.* options'],
  ['--dev.writeToDisk', 'Write test temporary files to disk'],
  ['--output.*', 'Internal parser helper for output.* options'],
  ['--output.emitAssets', 'Emit imported static assets'],
  [
    '--output.cleanDistPath',
    'Clean test temporary files before the test starts',
  ],
  ['--output.module', 'Output JavaScript files in ES module format'],
];

const poolOptionDefinitions: OptionDefinition[] = [
  ['--pool <type>', 'Shorthand for --pool.type'],
  [
    '--pool.type <type>',
    'Specify the test pool type (forks | threads | vmForks | vmThreads)',
  ],
  [
    '--pool.maxWorkers <value>',
    'Maximum number or percentage of workers (e.g. 4 or 50%)',
  ],
  [
    '--pool.memoryLimit <limit>',
    'Memory threshold for recycling reused forks or VM workers (e.g. 256MB or 50%)',
  ],
  [
    '--pool.execArgv <arg>',
    'Additional Node.js execArgv passed to worker processes (can be specified multiple times)',
  ],
];

const mergeReportsOptionDefinitions: OptionDefinition[] = [
  [
    '-c, --config <config>',
    'Specify the configuration file, can be a relative or absolute path',
  ],
  [
    '--config-loader <loader>',
    'Specify the loader to load the config file (auto | jiti | native)',
    { default: 'auto' },
  ],
  [
    '-r, --root <root>',
    'Specify the project root directory, can be an absolute path or a path relative to cwd',
  ],
  ['--coverage', 'Enable code coverage collection'],
  ...coverageOptionDefinitions,
  ['--reporters, --reporter <name>', 'Specify the reporter(s) to use'],
  ['--cleanup', 'Remove blob report inputs after merging'],
];

const hiddenPassthroughOptionDefinitions: OptionDefinition[] = [
  ['--isolate', 'Run tests in an isolated environment'],
];

const listCommandOptionDefinitions: OptionDefinition[] = [
  ['--filesOnly', 'only list the test files'],
  ['--json [boolean/path]', 'print tests as JSON or write to a file'],
  ['--includeSuites', 'include suites in output'],
  ['--printLocation', 'print test case location'],
  ['--summary', 'print a summary after the list'],
];

const applyOptions = (
  command: CAC | Command,
  definitions: readonly OptionDefinition[],
): void => {
  for (const [rawName, description, config] of definitions) {
    command.option(rawName, description, config);
  }
};

const applyRuntimeCommandOptions = (command: Command): void => {
  applyOptions(command, runtimeOptionDefinitions);
  applyOptions(command, poolOptionDefinitions);
};

/**
 * Derives the set of option names that consume a following value-bearing
 * argument, directly from the cac option definitions. cac treats an option as
 * value-taking when its rawName carries a `<required>` or `[optional]` token,
 * so any rawName containing a `<` or `[` is value-taking — the same way cac
 * classifies each option when it parses the rawName. Every comma-separated
 * alias before the first such token (e.g. both `-c` and `--config`) is
 * registered.
 *
 * Single owner: previously this was a hand-maintained literal that had to be
 * kept byte-for-byte in sync with the five option-definition arrays — adding a
 * new value-taking flag silently desynced argument splitting in
 * {@link getCliCommand}. Tokens stay RAW (no de-dashing/camelCasing) because
 * they are matched against `arg.split('=', 1)[0]`.
 */
const valueTakingOptionNames = (
  definitions: readonly OptionDefinition[][],
): Set<string> => {
  const names = new Set<string>();
  for (const group of definitions) {
    for (const [rawName] of group) {
      // The aliases end at the first `<required>` / `[optional]` token; an
      // option with neither token is a boolean flag, which is not value-taking.
      const lt = rawName.indexOf('<');
      const sq = rawName.indexOf('[');
      if (lt < 0 && sq < 0) {
        continue;
      }
      const tokenAt = lt < 0 ? sq : sq < 0 ? lt : Math.min(lt, sq);
      for (const alias of rawName.slice(0, tokenAt).split(',')) {
        const trimmed = alias.trim();
        if (trimmed) {
          names.add(trimmed);
        }
      }
    }
  }
  return names;
};

const requiredDotOptionNames = (
  definitions: readonly OptionDefinition[][],
): Set<string> => {
  const names = new Set<string>();
  for (const group of definitions) {
    for (const [rawName] of group) {
      const tokenAt = rawName.indexOf('<');
      if (tokenAt < 0) {
        continue;
      }
      for (const alias of rawName.slice(0, tokenAt).split(',')) {
        const trimmed = alias.trim();
        if (trimmed.includes('.')) {
          names.add(trimmed);
        }
      }
    }
  }
  return names;
};

const commands = new Set(['init', 'list', 'merge-reports', 'run', 'watch']);

export const valueTakingOptions: Set<string> = valueTakingOptionNames([
  runtimeOptionDefinitions,
  poolOptionDefinitions,
  mergeReportsOptionDefinitions,
  hiddenPassthroughOptionDefinitions,
  listCommandOptionDefinitions,
]);

export const requiredDotOptions: Set<string> = requiredDotOptionNames([
  runtimeOptionDefinitions,
  poolOptionDefinitions,
  mergeReportsOptionDefinitions,
  hiddenPassthroughOptionDefinitions,
  listCommandOptionDefinitions,
]);

const hasMissingRequiredOptionValue = (value: unknown): boolean =>
  value === true ||
  value === false ||
  (Array.isArray(value) && value.some(hasMissingRequiredOptionValue));

const validateRequiredDotOptionValues = (cli: CAC): void => {
  for (const option of [
    ...cli.globalCommand.options,
    ...(cli.matchedCommand?.options ?? []),
  ]) {
    if (!option.required || !requiredDotOptions.has(`--${option.name}`)) {
      continue;
    }

    const [root, ...path] = option.name.split('.');
    if (!root) {
      continue;
    }
    const value = path.reduce<unknown>((target, key) => {
      if (typeof target !== 'object' || target === null) {
        return undefined;
      }
      return (target as Record<string, unknown>)[key];
    }, cli.options[root]);

    if (hasMissingRequiredOptionValue(value)) {
      throw new Error(`option \`${option.rawName}\` value is missing`);
    }
  }
};

const getCliCommand = (argv: string[]): string | undefined => {
  for (let index = 2; index < argv.length; index++) {
    const arg = argv[index];

    if (arg === '--') {
      return;
    }

    if (!arg) {
      continue;
    }

    if (commands.has(arg)) {
      return arg;
    }

    if (!arg.startsWith('-')) {
      return;
    }

    const optionName = arg.split('=', 1)[0];
    if (
      optionName &&
      arg === optionName &&
      valueTakingOptions.has(optionName) &&
      argv[index + 1] &&
      !argv[index + 1]!.startsWith('-')
    ) {
      index++;
    }
  }

  return;
};

const normalizeCoverageCliArgs = (argv: string[]): string[] => {
  const command = getCliCommand(argv);
  if (command === 'init') {
    return argv;
  }

  return argv.map((arg) => {
    if (arg === '--coverage') {
      return '--coverage.enabled';
    }
    if (arg.startsWith('--coverage=')) {
      return `--coverage.enabled=${arg.slice('--coverage='.length)}`;
    }
    if (arg === '--no-coverage') {
      return '--coverage.enabled=false';
    }

    return arg;
  });
};

const normalizePoolCliArgs = (argv: string[]): string[] => {
  const hasPoolNestedOption = argv.some((arg) => arg.startsWith('--pool.'));

  if (!hasPoolNestedOption) {
    return argv;
  }

  const poolOptions = new Set(
    [...valueTakingOptions].filter((option) => option.startsWith('--pool.')),
  );
  for (const arg of argv) {
    const option = arg.split('=', 1)[0];
    if (option?.startsWith('--pool.') && !poolOptions.has(option)) {
      throw new Error(`Unknown option \`${option}\``);
    }
  }

  return argv.map((arg) => {
    if (arg === '--pool') {
      return '--pool.type';
    }
    if (arg.startsWith('--pool=')) {
      return `--pool.type=${arg.slice('--pool='.length)}`;
    }

    return arg;
  });
};

const normalizeBrowserCliArgs = (argv: string[]): string[] => {
  const separator = argv.indexOf('--');
  const args = separator === -1 ? argv : argv.slice(0, separator);
  if (
    !args.some(
      (arg) => arg.startsWith('--browser.') || arg.startsWith('--no-browser.'),
    )
  ) {
    return argv;
  }

  const hasScreenshotClean = args.some(
    (arg) =>
      arg.split('=', 1)[0] === screenshotCleanFlag ||
      arg === '--no-browser.screenshotFailures.clean',
  );
  const normalized: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const flag = arg.split('=', 1)[0]!.replace(/^--no-/, '--');
    if (flag.startsWith(`${screenshotFlag}.`) && flag !== screenshotCleanFlag) {
      throw new Error(`Unknown option \`${flag}\``);
    }
    // cac cannot assign .clean to a boolean parent. The cleanup option already enables capture.
    if (hasScreenshotClean && flag === screenshotFlag) {
      let value = arg.split('=')[1];
      if (
        arg === screenshotFlag &&
        (args[i + 1] === 'true' || args[i + 1] === 'false')
      ) {
        value = args[++i]!;
      }
      if (value === 'false' || arg.startsWith('--no-')) {
        throw new Error(
          `Cannot use ${screenshotCleanFlag} when failure screenshots are disabled.`,
        );
      }
      if (value && value !== 'true') normalized.push(value);
      continue;
    }
    if (arg === '--browser') {
      normalized.push('--browser.enabled');
    } else if (arg.startsWith('--browser=')) {
      normalized.push(`--browser.enabled=${arg.slice('--browser='.length)}`);
    } else if (arg === '--no-browser') {
      normalized.push('--browser.enabled=false');
    } else {
      normalized.push(arg);
    }
  }
  return separator === -1
    ? normalized
    : normalized.concat(argv.slice(separator));
};

type RawRetryCliValues = {
  retry?: (string | undefined)[];
  count?: (string | undefined)[];
  delay?: (string | undefined)[];
  condition?: (string | undefined)[];
};

const retryFlagToKey = new Map<string, keyof RawRetryCliValues>([
  ['--retry', 'retry'],
  ['--retry.count', 'count'],
  ['--retry.delay', 'delay'],
  ['--retry.condition', 'condition'],
]);

const normalizeRetryCliArgs = (argv: string[]): string[] => {
  const separator = argv.indexOf('--');
  const args = separator === -1 ? argv : argv.slice(0, separator);
  const hasRetryNestedOption = args.some(
    (arg, index) => index >= 2 && arg.startsWith('--retry.'),
  );

  if (hasRetryNestedOption) {
    for (let i = 2; i < args.length; i++) {
      const option = args[i]!.split('=', 1)[0];
      if (option?.startsWith('--retry.') && !retryFlagToKey.has(option)) {
        throw new Error(`Unknown option \`${option}\``);
      }
    }
  }

  let changed = false;
  const normalized: string[] = [];
  for (let i = 0; i < args.length; i++) {
    let arg = args[i]!;
    if (i >= 2 && hasRetryNestedOption) {
      if (arg === '--retry') {
        arg = '--retry.count';
        changed = true;
      } else if (arg.startsWith('--retry=')) {
        arg = `--retry.count=${arg.slice('--retry='.length)}`;
        changed = true;
      }
    }
    // `cac`'s `mri` treats empty `=` values (`--flag=`) as missing and steals
    // the next positional argument; splitting keeps the empty token attached.
    if (i >= 2 && arg.endsWith('=') && retryFlagToKey.has(arg.slice(0, -1))) {
      normalized.push(arg.slice(0, -1), '');
      changed = true;
    } else {
      normalized.push(arg);
    }
  }

  if (!changed) {
    return argv;
  }

  return separator === -1
    ? normalized
    : normalized.concat(argv.slice(separator));
};

const collectRawRetryCliValues = (argv: string[]): RawRetryCliValues => {
  const separator = argv.indexOf('--');
  const end = separator === -1 ? argv.length : separator;
  const collected: RawRetryCliValues = {};

  for (let i = 2; i < end; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--no-retry')) {
      const negatedKey = retryFlagToKey.get(arg.replace(/^--no-/, '--'));
      if (negatedKey) {
        collected[negatedKey] = [undefined];
      }
      continue;
    }

    const eqIndex = arg.indexOf('=');
    const flag = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    const key = retryFlagToKey.get(flag);
    if (!key) {
      continue;
    }

    const rawValue =
      eqIndex !== -1
        ? arg.slice(eqIndex + 1)
        : i + 1 < end && !argv[i + 1]!.startsWith('-')
          ? argv[++i]!
          : undefined;
    (collected[key] ??= []).push(rawValue);
  }

  return collected;
};

const restoreRawRetryValue = (
  parsedValue: unknown,
  rawValues: (string | undefined)[] | undefined,
  mode: 'all' | 'blank',
): unknown => {
  if (!rawValues?.length) {
    return parsedValue;
  }
  const restoreOne = (value: unknown, raw: string | undefined): unknown => {
    if (raw === undefined || typeof value === 'boolean') {
      return value;
    }
    // Keep raw tokens for `--retry.condition` (`0042`, `+500`) and blank values
    // for numeric flags (`""`, `"  "`) before `cac` numeric coercion mangles them.
    return mode === 'all' || raw.trim() === '' ? raw : value;
  };
  return Array.isArray(parsedValue)
    ? parsedValue.map((value, index) => restoreOne(value, rawValues[index]))
    : restoreOne(parsedValue, rawValues[0]);
};

const restoreRawRetryCliValues = (
  options: Record<string, unknown>,
  rawValues: RawRetryCliValues,
): void => {
  if (rawValues.retry) {
    options.retry = restoreRawRetryValue(
      options.retry,
      rawValues.retry,
      'blank',
    );
    return;
  }
  const retryOption = options.retry;
  if (
    typeof retryOption !== 'object' ||
    retryOption === null ||
    Array.isArray(retryOption)
  ) {
    return;
  }
  const retry = retryOption as Record<string, unknown>;
  if (rawValues.count) {
    retry.count = restoreRawRetryValue(retry.count, rawValues.count, 'blank');
  }
  if (rawValues.delay) {
    retry.delay = restoreRawRetryValue(retry.delay, rawValues.delay, 'blank');
  }
  if (rawValues.condition) {
    retry.condition = restoreRawRetryValue(
      retry.condition,
      rawValues.condition,
      'all',
    );
  }
};

const normalizeCliArgs = (argv: string[]): string[] =>
  normalizeRetryCliArgs(
    normalizePoolCliArgs(
      normalizeBrowserCliArgs(normalizeCoverageCliArgs(argv)),
    ),
  );

const allowedWildcardOptions = {
  browser: new Set([
    'enabled',
    'instances',
    'headless',
    'screenshotFailures',
    'port',
    'strictPort',
    'providerOptions',
  ]),
  source: new Set(['tsconfigPath']),
  dev: new Set(['writeToDisk']),
  output: new Set(['emitAssets', 'cleanDistPath', 'module']),
};

const allowedNestedWildcardOptions = {
  browser: new Set(['providerOptions', 'screenshotFailures']),
};

const validateWildcardOptions = (options: Record<string, unknown>): void => {
  for (const [name, allowedOptions] of Object.entries(allowedWildcardOptions)) {
    const value = options[name];

    if (value === undefined) {
      continue;
    }

    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`Unknown option \`--${name}\``);
    }

    for (const [key, optionValue] of Object.entries(value)) {
      if (!allowedOptions.has(key)) {
        throw new Error(`Unknown option \`--${name}.${key}\``);
      }

      if (
        typeof optionValue === 'object' &&
        optionValue !== null &&
        !Array.isArray(optionValue) &&
        !allowedNestedWildcardOptions[
          name as keyof typeof allowedNestedWildcardOptions
        ]?.has(key)
      ) {
        const nestedKey = Object.keys(optionValue)[0];
        throw new Error(
          `Unknown option \`--${name}.${key}${nestedKey ? `.${nestedKey}` : ''}\``,
        );
      }
    }
  }
};

const normalizeMixedCliOptions = (cli: CAC): void => {
  const originalParse = cli.parse.bind(cli);

  cli.parse = ((argv, options) => {
    const run = options?.run !== false;
    const normalizedArgv = normalizeCliArgs(argv ?? process.argv);
    const parsed = originalParse(normalizedArgv, {
      ...options,
      run: false,
    });
    restoreRawRetryCliValues(
      parsed.options as Record<string, unknown>,
      collectRawRetryCliValues(normalizedArgv),
    );
    if (run && parsed.options.color !== undefined) {
      const { color: flag } = parsed.options;
      setCliColor(Array.isArray(flag) ? flag.at(-1) : flag);
      delete parsed.options.color;
    }
    validateWildcardOptions(parsed.options as Record<string, unknown>);
    validateRequiredDotOptionValues(cli);
    if (run) {
      cli.runMatchedCommand();
    }
    return parsed;
  }) as CAC['parse'];
};

const filterHelpOptions = (
  sections: Array<{ title?: string; body: string }>,
  hiddenOptionPrefixes: string[],
) =>
  sections.map((section) => {
    if (section.title !== 'Options') {
      return section;
    }

    return {
      ...section,
      body: section.body
        .split('\n')
        .filter(
          (line) =>
            !hiddenOptionPrefixes.some((prefix) =>
              line.trimStart().startsWith(prefix),
            ),
        )
        .join('\n'),
    };
  });

const handleUnexpectedExit = (err: unknown) => {
  logger.error('Failed to run Rstest.');
  logger.error(formatError(err));
  process.exit(1);
};

const createCliRstest = async (options: CommonOptions) => {
  const [
    { loadCliConfig, applyAgentReporterDefault },
    { createRstestInstance },
  ] = await Promise.all([import('./init'), import('../api/createRstest')]);
  const cwd = process.cwd();
  const loaded = await loadCliConfig(options, cwd);
  const cliRoot = options.root ? getAbsolutePath(cwd, options.root) : undefined;
  // Instance-level flags are written to the base config before creation.
  // Every other flag replays per project through run().
  if (options.teardownTimeout !== undefined) {
    loaded.content.teardownTimeout = Number(options.teardownTimeout);
  }
  if (options.root !== undefined) {
    loaded.content.root = options.root;
  }
  applyAgentReporterDefault(loaded.content, options);
  const rstest = await createRstestInstance(
    { cwd, config: loaded, configLoader: options.configLoader },
    { embedded: false, cliRoot, ...cliHostRuntime() },
  );
  return { rstest, loaded };
};

const toRunOptions = (options: CommonOptions): RunOptions => {
  const {
    config: _config,
    configLoader: _configLoader,
    root: _root,
    teardownTimeout: _teardownTimeout,
    ...runOptions
  } = options;
  // `cac` hands raw CLI strings/scalars (e.g. `--coverage.enabled=false`,
  // single/repeated flags) that `mergeWithCLIOptions` normalizes inside `run()`.
  return runOptions as RunOptions;
};

const showBannerIfNeeded = (reporters: RstestConfig['reporters']): void => {
  if (!determineAgent().isAgent && !shouldOmitCliBanner(reporters)) {
    showRstest();
  }
};

const runOnce = async ({
  options,
  filters,
}: {
  options: CommonOptions;
  filters: string[];
}): Promise<void> => {
  const unexpectedlyExitHandler = (err: unknown) => handleUnexpectedExit(err);
  try {
    const { rstest } = await createCliRstest(options);
    showBannerIfNeeded(options.reporters ?? rstest.context.config.reporters);
    process.on('uncaughtException', unexpectedlyExitHandler);
    process.on('unhandledRejection', unexpectedlyExitHandler);
    await rstest.run({
      filters: filters.length ? filters : undefined,
      ...toRunOptions(options),
    });
    const { teardownTimeout } = rstest.context.config;
    if (teardownTimeout === Infinity) {
      return;
    }
    if (teardownTimeout > 0) {
      // Unref'd: if the process drains on its own this promise never resolves.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, teardownTimeout).unref();
      });
      logger.warn(
        `The process did not exit ${teardownTimeout}ms after the run finished, force exiting. A server, socket or timer left open, or a request started without await, in a reporter, a plugin or the config file is keeping the process alive. Set \`teardownTimeout: 0\` to exit immediately after a run.`,
      );
    }
    await flushOutputStreams();
    process.exit();
  } catch (err) {
    handleUnexpectedExit(err);
  }
};

const runWatch = async ({
  options,
  filters,
  isRestart = false,
}: {
  options: CommonOptions;
  filters: string[];
  isRestart?: boolean;
}): Promise<void> => {
  // A related selection is resolved once here and frozen for the whole session,
  // so under watch later edits stay invisible and an empty resolution yields a
  // session that can never run a test. Rejected up front, like the sharding
  // watch guard in the `Rstest` constructor.
  if (isRelatedRun(options)) {
    logger.error(
      'The `--related`, `--findRelatedTests`, and `--changed` options are not supported in watch mode. Use `rstest run` for a one-shot related run — watch already reruns tests affected by file changes.',
    );
    process.exit(1);
  }
  if (options.shard !== undefined) {
    logger.error('Test sharding is not supported in watch mode.');
    process.exit(1);
  }

  try {
    const [{ rstest, loaded }, { watchFilesForRestart }] = await Promise.all([
      createCliRstest(options),
      import('./restart'),
    ]);
    if (!isRestart) {
      showBannerIfNeeded(options.reporters ?? rstest.context.config.reporters);
    }
    process.on('uncaughtException', handleUnexpectedExit);
    process.on('unhandledRejection', handleUnexpectedExit);
    let startup: Promise<RstestWatcher> | undefined;
    await watchFilesForRestart({
      configFilePaths: [
        loaded.filePath,
        ...loaded.dependencies,
        ...filterProjects(
          rstest.context.projects.map((project) => ({
            config: { name: project.name },
            configFilePath: project.configFilePath,
            configFileDependencies: project.configFileDependencies,
          })),
          options,
        ).flatMap((project) => [
          project.configFilePath,
          ...(project.configFileDependencies ?? []),
        ]),
      ].filter((filePath): filePath is string => !!filePath),
      rootPath: rstest.context.rootPath,
      restart: async () => {
        process.off('uncaughtException', handleUnexpectedExit);
        process.off('unhandledRejection', handleUnexpectedExit);
        await startup
          ?.then(
            (watcher) => watcher.close(),
            () => {},
          )
          .catch((error) =>
            logger.log(color.red(`Error during cleanup: ${error}`)),
          );
        await runWatch({ options, filters, isRestart: true });
      },
    });
    const {
      related: _related,
      changed: _changed,
      shard: _shard,
      ...watchRunOptions
    } = toRunOptions(options);
    startup = rstest.watch({
      filters: filters.length ? filters : undefined,
      ...watchRunOptions,
    });
    await startup;
  } catch (err) {
    handleUnexpectedExit(err);
  }
};

export function createCli(): CAC {
  const cli = cac('rstest');
  cli.option('--color', 'Force color output (use --no-color to disable)');

  // Internal parser-helper wildcards, hidden from every command's help.
  const hiddenHelpPrefixes = ['--source.*', '--dev.*', '--output.*'];
  cli.help((sections) => {
    switch (cli.matchedCommand?.name) {
      case 'init':
      case 'merge-reports':
        return filterHelpOptions(sections, ['--isolate']);
      case 'list':
        // `list` shares the runtime option definitions but does not honor
        // `--onlyFailures` (the failure filter lives in the run path), so keep
        // it out of `list --help`.
        return filterHelpOptions(sections, [
          ...hiddenHelpPrefixes,
          '-f, --onlyFailures',
        ]);
      default:
        return filterHelpOptions(sections, hiddenHelpPrefixes);
    }
  });
  cli.version(RSTEST_VERSION);

  const defaultCommand = cli
    .command('[...filters]', 'run tests')
    .option('-w, --watch', 'Run tests in watch mode');
  applyRuntimeCommandOptions(defaultCommand);
  defaultCommand.action(
    async (
      filters: string[],
      options: CommonOptions & {
        watch?: boolean;
      },
    ) => {
      if (options.watch) {
        await runWatch({ options, filters });
      } else {
        await runOnce({ options, filters });
      }
    },
  );

  const runCommand = cli.command(
    'run [...filters]',
    'run tests without watch mode',
  );
  applyRuntimeCommandOptions(runCommand);
  runCommand.action(async (filters: string[], options: CommonOptions) => {
    await runOnce({ options, filters });
  });

  const watchCommand = cli.command(
    'watch [...filters]',
    'run tests in watch mode',
  );
  applyRuntimeCommandOptions(watchCommand);
  watchCommand.action(async (filters: string[], options: CommonOptions) => {
    await runWatch({ options, filters });
  });

  const listCommand = cli.command(
    'list [...filters]',
    'lists all test files that Rstest will run',
  );
  applyRuntimeCommandOptions(listCommand);
  applyOptions(listCommand, listCommandOptionDefinitions);
  listCommand.action(
    async (filters: string[], options: CommonOptions & ListCommandOptions) => {
      const cwd = process.cwd();
      let rootPath = cwd;
      try {
        const { rstest } = await createCliRstest(options);
        rootPath = rstest.context.rootPath;
        const {
          filesOnly,
          includeSuites,
          printLocation,
          json,
          summary,
          ...commonOptions
        } = options;
        const result = await rstest.listTests({
          ...toRunOptions(commonOptions),
          filters: filters.length ? filters : undefined,
          filesOnly,
          includeTaskLocation: printLocation || options.includeTaskLocation,
          includeSuites,
        });
        await renderListTests(result, {
          rootPath,
          // Public context keeps all configured projects; selection precedes
          // planning. A multi-browser project lists each browser instance as
          // its own project, so listed projects count as well.
          showProject:
            filterProjects(
              rstest.context.projects.map((project) => ({
                config: { name: project.name },
              })),
              commonOptions,
            ).length > 1 ||
            new Set(result.map((test) => test.project)).size > 1,
          filesOnly,
          json,
          includeSuites,
          printLocation,
          summary,
        });
      } catch (err) {
        const { ListTestsError } = await import('../api/listTestsError');
        if (err instanceof ListTestsError) {
          const { printError } = await import('../utils/error');
          for (const file of err.files) {
            logger.log(
              `${bgColor('bgRed', ' FAIL ')} ${relative(rootPath, file.testPath)}`,
            );
            for (const error of file.errors) {
              await printError(error, async () => null, rootPath);
            }
          }
          for (const error of err.unhandledErrors) {
            logger.stderr(bgColor('bgRed', ' Unhandled Error '));
            await printError(error, async () => null, rootPath);
          }
          process.exit(1);
        }
        logger.error('Failed to run Rstest list.');
        logger.error(formatError(err));
        process.exit(1);
      }
    },
  );

  const mergeReportsCommand = cli.command(
    'merge-reports [path]',
    'Merge blob reports from multiple shards into a unified report',
  );
  applyOptions(mergeReportsCommand, mergeReportsOptionDefinitions);
  applyOptions(mergeReportsCommand, hiddenPassthroughOptionDefinitions);
  mergeReportsCommand.action(
    async (
      path: string | undefined,
      options: CommonOptions & { cleanup?: boolean },
    ) => {
      try {
        const [
          { loadCliConfig, applyAgentReporterDefault, mergeWithCLIOptions },
          { createRstestInstance },
        ] = await Promise.all([
          import('./init'),
          import('../api/createRstest'),
        ]);
        const cwd = process.cwd();
        const loaded = await loadCliConfig(options, cwd);
        mergeWithCLIOptions(loaded.content, options);
        applyAgentReporterDefault(loaded.content, options);
        // The internal CLI runtime, not the embeddable public API: a reporter
        // failure after the payload is dispatched only raises the internal exit
        // code, so the command mirrors it to fail the process. run/watch get the
        // same mirroring from `createCliRstest`.
        const rstest = await createRstestInstance(
          { cwd, config: loaded, configLoader: options.configLoader },
          { embedded: false, ...cliHostRuntime() },
        );
        showBannerIfNeeded(rstest.context.config.reporters);

        // No payload-status check: `onExitCodeChange` already mirrored every
        // exit-code raise (including reporter failures after the payload).
        await rstest.mergeReports({
          path,
          cleanup: options.cleanup,
        });
      } catch (err) {
        logger.error('Failed to merge reports.');
        logger.error(formatError(err));
        process.exit(1);
      }
    },
  );

  // init command - initialize rstest configuration
  cli
    .command('init [project]', 'Initialize rstest configuration')
    .option('--yes', 'Use default options (non-interactive)')
    .option('--isolate', 'Run tests in an isolated environment')
    .action(async (project: string | undefined, options: { yes?: boolean }) => {
      try {
        let selectedProject = project;

        // If no project specified, show selection menu
        if (!selectedProject) {
          const { select, isCancel } = await import('@clack/prompts');

          console.log();
          const selected = await select({
            message: 'What would you like to initialize?',
            options: [
              {
                value: 'browser',
                label: 'browser',
                hint: 'Browser mode for component testing',
              },
            ],
          });

          if (isCancel(selected)) {
            console.log(color.yellow('Operation cancelled.'));
            process.exit(0);
          }

          selectedProject = selected as string;
        }

        if (selectedProject === 'browser') {
          const { create } = await import('./init/browser');
          await create({ yes: options.yes });
        } else {
          logger.error(
            `Unknown project type: "${selectedProject}". Available: browser`,
          );
          process.exit(1);
        }
      } catch (err) {
        logger.error('Failed to initialize rstest.');
        logger.error(formatError(err));
        process.exit(1);
      }
    });

  normalizeMixedCliOptions(cli);

  return cli;
}

export function setupCommands(argv: string[]): void {
  const cli = createCli();
  cli.parse(argv);
}
