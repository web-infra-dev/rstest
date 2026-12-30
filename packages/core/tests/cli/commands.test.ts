import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalize } from 'pathe';
import { describe, expect, it, onTestFinished, rs } from '@rstest/core';
import {
  getForceRerunTriggerFiles,
  getForceRerunTriggers,
  isRelatedRun,
  normalizeRunnerFilters,
  resolveChangedFiles,
  validateRelatedOptions,
} from '../../src/core/execution/buildRunner';
import {
  createCli,
  requiredDotOptions,
  valueTakingOptions,
} from '../../src/cli/commands';

const renderHelp = (argv: string[]): string => {
  const logs: string[] = [];

  rs.spyOn(console, 'info').mockImplementation((...args) => {
    logs.push(args.join(' '));
  });

  onTestFinished(() => {
    rs.resetAllMocks();
  });

  createCli().parse(argv, { run: false });

  return logs.join('\n');
};

describe('valueTakingOptions (derived from option definitions)', () => {
  it('derives exactly the value-taking option names across all definition groups', () => {
    expect([...valueTakingOptions].sort()).toEqual(
      [
        '-c',
        '-r',
        '-t',
        '--bail',
        '--browser.instances',
        '--browser.port',
        '--changed',
        '--config',
        '--config-loader',
        '--coverage.changed',
        '--coverage.exclude',
        '--coverage.include',
        '--coverage.provider',
        '--coverage.reporters',
        '--coverage.reportsDirectory',
        '--exclude',
        '--hookTimeout',
        '--teardownTimeout',
        '--include',
        '--json',
        '--maxConcurrency',
        '--pool',
        '--pool.execArgv',
        '--pool.memoryLimit',
        '--pool.maxWorkers',
        '--pool.type',
        '--project',
        '--reporter',
        '--reporters',
        '--retry',
        '--retry.condition',
        '--retry.count',
        '--retry.delay',
        '--repeats',
        '--root',
        '--shard',
        '--silent',
        '--source.tsconfigPath',
        '--slowTestThreshold',
        '--testEnvironment',
        '--testNamePattern',
        '--testTimeout',
      ].sort(),
    );
  });

  it('excludes boolean flags that take no value', () => {
    expect(valueTakingOptions.has('--globals')).toBe(false);
    expect(valueTakingOptions.has('--isolate')).toBe(false);
    expect(valueTakingOptions.has('--coverage')).toBe(false);
    expect(valueTakingOptions.has('--browser.providerOptions.*')).toBe(false);
    expect(valueTakingOptions.has('--output.emitAssets')).toBe(false);
    expect(valueTakingOptions.has('--output.cssModules')).toBe(false);
  });
});

describe('requiredDotOptions (derived from option definitions)', () => {
  it('derives the required dot-notation option names', () => {
    expect([...requiredDotOptions].sort()).toEqual(
      [
        '--browser.instances',
        '--browser.port',
        '--coverage.exclude',
        '--coverage.include',
        '--coverage.provider',
        '--coverage.reporters',
        '--coverage.reportsDirectory',
        '--pool.execArgv',
        '--pool.memoryLimit',
        '--pool.maxWorkers',
        '--pool.type',
        '--retry.condition',
        '--retry.count',
        '--retry.delay',
        '--source.tsconfigPath',
      ].sort(),
    );
  });

  it('excludes optional and boolean dot-notation flags', () => {
    expect(requiredDotOptions.has('--coverage.changed')).toBe(false);
    expect(requiredDotOptions.has('--coverage.enabled')).toBe(false);
    expect(requiredDotOptions.has('--browser.enabled')).toBe(false);
    expect(requiredDotOptions.has('--browser.providerOptions.*')).toBe(false);
    expect(requiredDotOptions.has('--output.emitAssets')).toBe(false);
  });
});

describe('CLI color flags', () => {
  it.each([
    { args: [], expected: undefined },
    { args: ['--color'], expected: true },
    { args: ['--no-color'], expected: false },
    { args: ['--', '--no-color'], expected: undefined },
  ])('parses $args without consuming file filters', ({ args, expected }) => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', 'example.test.ts', ...args],
      { run: false },
    );
    expect(parsed.options.color).toBe(expected);
    expect(parsed.args).toEqual(['example.test.ts']);
  });

  it('shows both flags in command help', () => {
    const help = renderHelp(['node', 'rstest', 'run', '--help']);
    expect(help).toContain('--color');
    expect(help).toContain('--no-color');
  });
});

describe('CLI help output', () => {
  it('shows list-specific options for list help', () => {
    const help = renderHelp(['node', 'rstest', 'list', '--help']);

    expect(help).toContain('--summary');
    expect(help).toContain('--filesOnly');
    expect(help).toContain('--changed');
    expect(help).toContain('--coverage.changed');
    expect(help).not.toContain('--cleanup');
  });

  it('shows only init-specific options for init help', () => {
    const help = renderHelp(['node', 'rstest', 'init', '--help']);

    expect(help).toContain('--yes');
    expect(help).not.toContain('--coverage');
    expect(help).not.toContain('--reporter');
    expect(help).not.toContain('--browser');
  });

  it('shows only merge-reports options for merge-reports help', () => {
    const help = renderHelp(['node', 'rstest', 'merge-reports', '--help']);

    expect(help).toContain('--cleanup');
    expect(help).toContain('--coverage');
    expect(help).toContain('--coverage.include');
    expect(help).toContain('--coverage.reporters');
    expect(help).toContain('--coverage.reportsDirectory');
    expect(help).toContain('--reporter');
    expect(help).toContain('--config-loader');
    expect(help).not.toContain('--browser');
    expect(help).not.toContain('--update');
    expect(help).not.toContain('--testTimeout');
  });

  it('rejects unrelated runtime options for init', () => {
    const cli = createCli();

    expect(() =>
      cli.parse(['node', 'rstest', 'init', '--coverage'], { run: true }),
    ).toThrow('Unknown option `--coverage`');
  });

  it('allows --coverage to be mixed with nested coverage options', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--coverage', '--coverage.changed=HEAD'],
      { run: false },
    );

    expect(parsed.options.coverage).toEqual({
      enabled: true,
      changed: 'HEAD',
    });
  });

  it('normalizes --coverage before value-taking coverage options', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--coverage', '--config', 'rstest.config.ts'],
      { run: false },
    );

    expect(parsed.options.coverage).toEqual({
      enabled: true,
    });
    expect(parsed.options.config).toBe('rstest.config.ts');
  });

  it('does not consume positional filters after --coverage', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--coverage', 'path/to/file.test.ts'],
      { run: false },
    );

    expect(parsed.options.coverage).toEqual({
      enabled: true,
    });
    expect(parsed.args).toEqual(['path/to/file.test.ts']);
  });

  it('preserves nested coverage options when followed by --coverage', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--coverage.changed=HEAD', '--coverage'],
      { run: false },
    );

    expect(parsed.options.coverage).toEqual({
      changed: 'HEAD',
      enabled: true,
    });
  });

  it('allows --coverage=false to be mixed with nested coverage options', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--coverage=false', '--coverage.changed=HEAD'],
      { run: false },
    );

    expect(parsed.options.coverage).toEqual({
      enabled: false,
      changed: 'HEAD',
    });
  });

  it('normalizes --coverage for merge-reports command', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'merge-reports', '--coverage'],
      { run: false },
    );

    expect(parsed.options.coverage).toEqual({ enabled: true });
  });

  it('normalizes --coverage for merge-reports command after global options', () => {
    const parsed = createCli().parse(
      [
        'node',
        'rstest',
        '--config',
        'rstest.config.ts',
        'merge-reports',
        '--coverage',
      ],
      { run: false },
    );

    expect(parsed.options.config).toBe('rstest.config.ts');
    expect(parsed.options.coverage).toEqual({ enabled: true });
  });

  it('accepts coverage finalization options for merge-reports', () => {
    const parsed = createCli().parse(
      [
        'node',
        'rstest',
        'merge-reports',
        '--coverage',
        '--coverage.include',
        'src/**',
        '--coverage.include=test/**',
        '--coverage.reporters=json-summary',
        '--coverage.reporters=text',
        '--coverage.reportsDirectory',
        'custom-coverage',
      ],
      { run: false },
    );

    expect(parsed.options.coverage).toEqual({
      enabled: true,
      include: ['src/**', 'test/**'],
      reporters: ['json-summary', 'text'],
      reportsDirectory: 'custom-coverage',
    });
  });

  it('allows --pool shorthand to be mixed with nested pool options', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--pool', 'forks', '--pool.maxWorkers', '1'],
      { run: false },
    );

    expect(parsed.options.pool).toEqual({
      type: 'forks',
      maxWorkers: 1,
    });
  });

  it('preserves nested pool options when followed by --pool shorthand', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--pool.maxWorkers', '1', '--pool', 'forks'],
      { run: false },
    );

    expect(parsed.options.pool).toEqual({
      maxWorkers: 1,
      type: 'forks',
    });
  });

  it('allows --pool= shorthand to be mixed with nested pool options', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--pool=forks', '--pool.maxWorkers=1'],
      { run: false },
    );

    expect(parsed.options.pool).toEqual({
      type: 'forks',
      maxWorkers: 1,
    });
  });

  it('rejects missing values for required pool dot-notation options', () => {
    const cli = createCli();

    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--pool.type'], { run: false }),
    ).toThrow('option `--pool.type <type>` value is missing');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--pool.maxWorkers'], {
        run: false,
      }),
    ).toThrow('option `--pool.maxWorkers <value>` value is missing');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--pool.execArgv'], { run: false }),
    ).toThrow('option `--pool.execArgv <arg>` value is missing');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--pool.memoryLimit'], {
        run: false,
      }),
    ).toThrow('option `--pool.memoryLimit <limit>` value is missing');
  });

  it('accepts required pool dot-notation option values', () => {
    const parsed = createCli().parse(
      [
        'node',
        'rstest',
        'run',
        '--pool.type=forks',
        '--pool.maxWorkers',
        '2',
        '--pool.memoryLimit',
        '256MB',
        '--pool.execArgv=--no-warnings',
      ],
      { run: false },
    );

    expect(parsed.options.pool).toEqual({
      type: 'forks',
      maxWorkers: 2,
      memoryLimit: '256MB',
      execArgv: '--no-warnings',
    });
  });

  it('rejects unknown pool dot-notation options', () => {
    expect(() =>
      createCli().parse(
        ['node', 'rstest', 'run', '--pool.vmMemoryLimit', '256MB'],
        { run: false },
      ),
    ).toThrow('Unknown option `--pool.vmMemoryLimit`');
  });

  it('parses --retry and --retry.* dot-notation options', () => {
    const scalar = createCli().parse(
      ['node', 'rstest', 'run', '--retry', '3'],
      {
        run: false,
      },
    );
    expect(scalar.options.retry).toBe(3);

    const nested = createCli().parse(
      [
        'node',
        'rstest',
        'run',
        '--retry.count',
        '3',
        '--retry.delay',
        '500',
        '--retry.condition',
        'timeout',
      ],
      { run: false },
    );
    expect(nested.options.retry).toEqual({
      count: 3,
      delay: 500,
      condition: 'timeout',
    });

    const mixed = createCli().parse(
      ['node', 'rstest', 'run', '--retry=3', '--retry.delay=250'],
      { run: false },
    );
    expect(mixed.options.retry).toEqual({
      count: 3,
      delay: 250,
    });
  });

  it('preserves raw retry tokens before -- against cac numeric coercion', () => {
    expect(
      createCli().parse(
        [
          'node',
          'rstest',
          'run',
          '--retry.condition',
          '0042',
          '--',
          '--retry.condition',
          '9999',
        ],
        { run: false },
      ).options,
    ).toMatchObject({
      retry: { condition: '0042' },
      '--': ['--retry.condition', '9999'],
    });

    expect(
      createCli().parse(['node', 'rstest', 'run', '--retry.condition=0042'], {
        run: false,
      }).options.retry,
    ).toEqual({ condition: '0042' });

    expect(
      createCli().parse(
        ['node', 'rstest', 'run', '--retry.condition', '+500'],
        { run: false },
      ).options.retry,
    ).toEqual({ condition: '+500' });

    expect(
      createCli().parse(
        ['node', 'rstest', 'run', '--retry.count', '', '--retry.delay', '  '],
        { run: false },
      ).options.retry,
    ).toEqual({ count: '', delay: '  ' });

    const emptyEquals = createCli().parse(
      ['node', 'rstest', 'run', '--retry.count=', 'foo.test.ts'],
      { run: false },
    );
    expect(emptyEquals.options.retry).toEqual({ count: '' });
    expect(emptyEquals.args).toEqual(['foo.test.ts']);
  });

  it('rejects missing values and unknown flags for --retry.*', () => {
    for (const [flag, raw] of [
      ['--retry.count', '--retry.count <times>'],
      ['--retry.delay', '--retry.delay <ms>'],
      ['--retry.condition', '--retry.condition <pattern>'],
    ]) {
      expect(() =>
        createCli().parse(['node', 'rstest', 'run', flag!], { run: false }),
      ).toThrow(`option \`${raw}\` value is missing`);
    }

    expect(() =>
      createCli().parse(['node', 'rstest', 'run', '--retry.max', '2'], {
        run: false,
      }),
    ).toThrow('Unknown option `--retry.max`');
  });

  it('rejects missing values in repeated required pool dot-notation options', () => {
    const cli = createCli();

    expect(() =>
      cli.parse(
        [
          'node',
          'rstest',
          'run',
          '--pool.execArgv=--inspect',
          '--pool.execArgv',
        ],
        { run: false },
      ),
    ).toThrow('option `--pool.execArgv <arg>` value is missing');
  });

  it('allows --browser shorthand to be mixed with nested browser options', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--browser', '--browser.instances', 'chromium'],
      { run: false },
    );

    expect(parsed.options.browser).toEqual({
      enabled: true,
      instances: 'chromium',
    });
  });

  it('preserves nested browser options when followed by --browser', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--browser.instances', 'chromium', '--browser'],
      { run: false },
    );

    expect(parsed.options.browser).toEqual({
      instances: 'chromium',
      enabled: true,
    });
  });

  it('allows browser disabling shorthand to be mixed with nested browser options', () => {
    const parsed = createCli().parse(
      [
        'node',
        'rstest',
        'run',
        '--no-browser',
        '--browser.instances',
        'chromium',
      ],
      { run: false },
    );

    expect(parsed.options.browser).toEqual({
      enabled: false,
      instances: 'chromium',
    });
  });

  it.each([
    { args: ['--browser.screenshotFailures.clean', 'false'], clean: false },
    { args: ['--browser.screenshotFailures.clean=false'], clean: false },
    { args: ['--browser.screenshotFailures.clean'], clean: true },
    {
      args: [
        '--browser.screenshotFailures',
        '--browser.screenshotFailures.clean=false',
      ],
      clean: false,
    },
    {
      args: [
        '--browser.screenshotFailures.clean=false',
        '--browser.screenshotFailures',
        'true',
      ],
      clean: false,
    },
  ])(
    'parses screenshot cleanup and preserves test filters: $args',
    ({ args, clean }) => {
      const parsed = createCli().parse(
        ['node', 'rstest', 'run', ...args, 'login.test.ts'],
        { run: false },
      );
      expect(parsed.options.browser).toEqual({ screenshotFailures: { clean } });
      expect(parsed.args).toEqual(['login.test.ts']);
    },
  );

  it.each([
    [
      '--browser.screenshotFailures=false',
      '--browser.screenshotFailures.clean',
    ],
    [
      '--browser.screenshotFailures.clean=false',
      '--browser.screenshotFailures',
      'false',
    ],
  ])('rejects cleanup with disabled screenshot capture', (...args) => {
    expect(() =>
      createCli().parse(['node', 'rstest', 'run', ...args], { run: false }),
    ).toThrow('when failure screenshots are disabled');
  });

  it.each([
    '--browser.screenshotFailures.keep',
    '--browser.screenshotFailures.clean.unused',
  ])('rejects unknown screenshot options: %s', (flag) => {
    expect(() =>
      createCli().parse(['node', 'rstest', 'run', flag], { run: false }),
    ).toThrow(`Unknown option \`${flag}\``);
  });

  it('allows provider-specific browser options', () => {
    const parsed = createCli().parse(
      [
        'node',
        'rstest',
        'run',
        '--browser.providerOptions.launch.channel=chrome',
      ],
      { run: false },
    );

    expect(parsed.options.browser).toEqual({
      providerOptions: {
        launch: {
          channel: 'chrome',
        },
      },
    });
  });

  it('rejects missing values for required browser dot-notation options', () => {
    const cli = createCli();

    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--browser.instances'], {
        run: false,
      }),
    ).toThrow('option `--browser.instances <name>` value is missing');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--browser.port'], { run: false }),
    ).toThrow('option `--browser.port <port>` value is missing');
  });

  it('rejects removed --browser.name flag as an unknown option', () => {
    expect(() =>
      createCli().parse(['node', 'rstest', 'run', '--browser.name=chromium'], {
        run: false,
      }),
    ).toThrow('Unknown option `--browser.name`');
  });

  it('accepts --reporters and populates options.reporters', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--reporters', 'verbose'],
      { run: false },
    );

    expect(parsed.options.reporters).toBe('verbose');
  });

  it('accepts legacy --reporter as an alias for --reporters', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--reporter', 'verbose', '--reporter=junit'],
      { run: false },
    );

    expect(parsed.options.reporters).toEqual(['verbose', 'junit']);
  });

  it('accepts source, dev, and output nested options', () => {
    const parsed = createCli().parse(
      [
        'node',
        'rstest',
        'run',
        '--source.tsconfigPath',
        'tsconfig.test.json',
        '--dev.writeToDisk',
        '--output.emitAssets=false',
        '--output.cleanDistPath',
        '--no-output.module',
      ],
      { run: false },
    );

    expect(parsed.options.source).toEqual({
      tsconfigPath: 'tsconfig.test.json',
    });
    expect(parsed.options.dev).toEqual({
      writeToDisk: true,
    });
    expect(parsed.options.output).toEqual({
      emitAssets: false,
      cleanDistPath: true,
      module: false,
    });
  });

  it('accepts --allowOnly flag in positive, negated, and kebab-case forms', () => {
    for (const [flag, expected] of [
      ['--allowOnly', true],
      ['--allowOnly=false', false],
      ['--no-allowOnly', false],
      ['--allow-only', true],
      ['--no-allow-only', false],
      ['--allow-only=false', 'false'],
    ] as const) {
      expect(
        createCli().parse(['node', 'rstest', 'run', flag], { run: false })
          .options.allowOnly,
      ).toBe(expected);
    }
  });

  it('rejects missing values for required source dot-notation options', () => {
    const cli = createCli();

    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--source.tsconfigPath'], {
        run: false,
      }),
    ).toThrow('option `--source.tsconfigPath <path>` value is missing');
  });

  it('hides internal parser helper options from command help', () => {
    const help = renderHelp(['node', 'rstest', 'run', '--help']);

    expect(help).toContain('--source.tsconfigPath');
    expect(help).toContain('--output.emitAssets');
    expect(help).not.toContain('--output.cssModules');
    expect(help).not.toContain('--source.*');
    expect(help).not.toContain('--dev.*');
    expect(help).not.toContain('--output.*');
  });

  it('rejects unknown source, dev, and output nested options', () => {
    const cli = createCli();

    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--source.unknown'], { run: false }),
    ).toThrow('Unknown option `--source.unknown`');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--dev.unknown'], { run: false }),
    ).toThrow('Unknown option `--dev.unknown`');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--output.unknown'], { run: false }),
    ).toThrow('Unknown option `--output.unknown`');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--output.cssModules'], {
        run: false,
      }),
    ).toThrow('Unknown option `--output.cssModules`');
  });

  it('rejects deeper source, dev, and output nested options', () => {
    const cli = createCli();

    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--source.tsconfigPath.foo'], {
        run: false,
      }),
    ).toThrow('Unknown option `--source.tsconfigPath.foo`');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--dev.writeToDisk.foo'], {
        run: false,
      }),
    ).toThrow('Unknown option `--dev.writeToDisk.foo`');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--output.module.foo'], {
        run: false,
      }),
    ).toThrow('Unknown option `--output.module.foo`');
  });

  it('rejects bare source, dev, and output parser helper options', () => {
    const cli = createCli();

    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--source'], { run: false }),
    ).toThrow('Unknown option `--source`');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--dev'], { run: false }),
    ).toThrow('Unknown option `--dev`');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--output'], { run: false }),
    ).toThrow('Unknown option `--output`');
  });

  it('accepts --coverage.* and populates nested coverage options', () => {
    const parsed = createCli().parse(
      [
        'node',
        'rstest',
        'run',
        '--coverage.include',
        'src/**',
        '--coverage.include=test/**',
        '--coverage.exclude',
        'src/generated/**',
        '--coverage.exclude=**/*.d.ts',
        '--coverage.reporters',
        'text',
        '--coverage.reporters=json',
        '--coverage.reportsDirectory',
        'custom-coverage',
        '--coverage.reportOnFailure',
        '--coverage.clean=false',
        '--coverage.allowExternal',
      ],
      { run: false },
    );

    expect(parsed.options.coverage).toEqual({
      include: ['src/**', 'test/**'],
      exclude: ['src/generated/**', '**/*.d.ts'],
      reporters: ['text', 'json'],
      reportsDirectory: 'custom-coverage',
      reportOnFailure: true,
      clean: false,
      allowExternal: true,
    });
  });

  it('rejects missing values for required coverage dot-notation options', () => {
    const cli = createCli();

    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--coverage.provider'], {
        run: false,
      }),
    ).toThrow('option `--coverage.provider <provider>` value is missing');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--coverage.include'], {
        run: false,
      }),
    ).toThrow('option `--coverage.include <pattern>` value is missing');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--coverage.exclude'], {
        run: false,
      }),
    ).toThrow('option `--coverage.exclude <pattern>` value is missing');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--coverage.reporters'], {
        run: false,
      }),
    ).toThrow('option `--coverage.reporters <reporter>` value is missing');
    expect(() =>
      cli.parse(['node', 'rstest', 'run', '--coverage.reportsDirectory'], {
        run: false,
      }),
    ).toThrow('option `--coverage.reportsDirectory <dir>` value is missing');
  });

  it('rejects missing values in repeated required coverage dot-notation options', () => {
    const cli = createCli();

    expect(() =>
      cli.parse(
        [
          'node',
          'rstest',
          'run',
          '--coverage.include=src/**',
          '--coverage.include',
        ],
        { run: false },
      ),
    ).toThrow('option `--coverage.include <pattern>` value is missing');
  });

  it('accepts optional coverage dot-notation options without a value', () => {
    const parsed = createCli().parse(
      ['node', 'rstest', 'run', '--coverage.changed'],
      { run: false },
    );

    expect(parsed.options.coverage).toEqual({
      changed: true,
    });
  });
});

describe('normalizeRunnerFilters', () => {
  it('coerces numeric filters to strings before normalizing them', () => {
    expect(normalizeRunnerFilters([1, 'tests\\foo.test.ts'])).toEqual([
      '1',
      'tests/foo.test.ts',
    ]);
  });

  it('preserves omitted and explicit empty filters', () => {
    expect(normalizeRunnerFilters(undefined)).toBeUndefined();
    expect(normalizeRunnerFilters([])).toEqual([]);
  });
});

const runGit = async (cwd: string, args: string[]) => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
  });

  return stdout.trim();
};

const commitGitChanges = async (cwd: string, message: string) => {
  await runGit(cwd, ['add', '-A']);
  await runGit(cwd, [
    '-c',
    'user.name=rstest',
    '-c',
    'user.email=rstest@example.com',
    'commit',
    '-m',
    message,
  ]);
};

const createGitFixture = async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'rstest-changed-'));

  onTestFinished(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  await runGit(cwd, ['init']);
  await writeFile(join(cwd, 'base.ts'), 'export const base = 1;\n');
  await commitGitChanges(cwd, 'init');

  return cwd;
};

describe('getForceRerunTriggers', () => {
  it('includes project-level force rerun triggers', () => {
    expect(
      getForceRerunTriggers({
        rootTriggers: ['**/package.json/**', 'shared/rstest.config.ts'],
        projects: [
          {
            normalizedConfig: {
              forceRerunTriggers: ['apps/a/rsbuild.config.ts'],
            },
          },
          {
            normalizedConfig: {
              forceRerunTriggers: [
                'apps/b/rspack.config.ts',
                'shared/rstest.config.ts',
              ],
            },
          },
        ],
      }),
    ).toEqual([
      '**/package.json/**',
      'shared/rstest.config.ts',
      'apps/a/rsbuild.config.ts',
      'apps/b/rspack.config.ts',
    ]);
  });
});

describe('getForceRerunTriggerFiles', () => {
  it('matches Windows-style absolute triggers', () => {
    const rootPath = 'C:\\repo';

    expect(
      getForceRerunTriggerFiles({
        changedFiles: ['C:\\repo\\rsbuild.config.ts'],
        triggers: ['C:\\repo\\rsbuild.config.ts'],
        rootPath,
      }),
    ).toEqual(['C:\\repo\\rsbuild.config.ts']);
  });

  it('returns only changed files that match force rerun triggers', () => {
    const rootPath = normalize(join('workspace', 'project'));
    const packageJson = normalize(join(rootPath, 'package.json'));
    const configFile = normalize(join(rootPath, 'rstest.config.ts'));

    expect(
      getForceRerunTriggerFiles({
        changedFiles: [
          packageJson,
          normalize(join(rootPath, 'src/index.ts')),
          configFile,
        ],
        triggers: ['package.json', configFile],
        rootPath,
      }),
    ).toEqual([packageJson, configFile]);
  });
});

describe('related CLI options', () => {
  it('rejects related and changed used together', () => {
    expect(() =>
      validateRelatedOptions({ related: true, changed: true }),
    ).toThrow(
      'Options `--related`, `--findRelatedTests`, and `--changed` cannot be used together.',
    );
  });

  it('treats changed commit values as related runs', () => {
    validateRelatedOptions({ changed: 'HEAD' });

    expect(() =>
      validateRelatedOptions({ changed: 'HEAD', related: true }),
    ).toThrow(
      'Options `--related`, `--findRelatedTests`, and `--changed` cannot be used together.',
    );
  });

  it('treats changed false as a disabled selector', () => {
    expect(isRelatedRun({ changed: false })).toBe(false);
    expect(() =>
      validateRelatedOptions({ related: true, changed: false }),
    ).not.toThrow();
  });

  it('wraps git errors when resolving changed files', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'rstest-changed-no-git-'));

    onTestFinished(async () => {
      await rm(cwd, { recursive: true, force: true });
    });

    await expect(resolveChangedFiles(cwd)).rejects.toThrow(
      `Failed to resolve changed files for \`--changed\` from ${normalize(cwd)}. Make sure the current root is inside a Git repository.`,
    );
  });

  it('resolves changed files from the Git root as absolute paths', async () => {
    const cwd = await createGitFixture();
    const nestedDir = join(cwd, 'packages/app');

    await writeFile(join(cwd, 'base.ts'), 'export const base = 2;\n');
    await writeFile(join(cwd, 'staged.ts'), 'export const staged = 1;\n');
    await writeFile(join(cwd, 'untracked.ts'), 'export const untracked = 1;\n');
    await mkdir(nestedDir, { recursive: true });
    await runGit(cwd, ['add', 'staged.ts']);

    await expect(resolveChangedFiles(nestedDir)).resolves.toEqual([
      normalize(join(cwd, 'base.ts')),
      normalize(join(cwd, 'staged.ts')),
      normalize(join(cwd, 'untracked.ts')),
    ]);
  });

  it('preserves special changed file paths', async () => {
    const cwd = await createGitFixture();
    const files = [' leading-space.ts', 'unicode-你好.ts'];

    await Promise.all(
      files.map((file) =>
        writeFile(join(cwd, file), 'export const value = 1;\n'),
      ),
    );

    await expect(resolveChangedFiles(cwd)).resolves.toEqual(
      expect.arrayContaining(files.map((file) => normalize(join(cwd, file)))),
    );
  });

  it('combines committed, staged, and unstaged files since a commit', async () => {
    const cwd = await createGitFixture();
    const baseCommit = await runGit(cwd, ['rev-parse', 'HEAD']);

    await writeFile(join(cwd, 'committed.ts'), 'export const committed = 1;\n');
    await runGit(cwd, ['add', '.']);
    await runGit(cwd, [
      '-c',
      'user.name=rstest',
      '-c',
      'user.email=rstest@example.com',
      'commit',
      '-m',
      'change committed',
    ]);
    await writeFile(join(cwd, 'staged.ts'), 'export const staged = 1;\n');
    await writeFile(join(cwd, 'unstaged.ts'), 'export const unstaged = 1;\n');
    await runGit(cwd, ['add', 'staged.ts']);

    await expect(resolveChangedFiles(cwd, baseCommit)).resolves.toEqual([
      normalize(join(cwd, 'committed.ts')),
      normalize(join(cwd, 'staged.ts')),
      normalize(join(cwd, 'unstaged.ts')),
    ]);
  });

  it('includes unstaged, staged, and committed deletions', async () => {
    const cwd = await createGitFixture();
    await writeFile(join(cwd, 'unstaged-del.ts'), 'export const a = 1;\n');
    await writeFile(join(cwd, 'staged-del.ts'), 'export const b = 2;\n');
    await writeFile(join(cwd, 'committed-del.ts'), 'export const c = 3;\n');
    await commitGitChanges(cwd, 'add files');
    const baseCommit = await runGit(cwd, ['rev-parse', 'HEAD']);

    await rm(join(cwd, 'committed-del.ts'));
    await commitGitChanges(cwd, 'delete committed file');

    await rm(join(cwd, 'staged-del.ts'));
    await runGit(cwd, ['add', '-A']);

    await rm(join(cwd, 'unstaged-del.ts'));

    await expect(resolveChangedFiles(cwd)).resolves.toEqual([
      normalize(join(cwd, 'staged-del.ts')),
      normalize(join(cwd, 'unstaged-del.ts')),
    ]);
    await expect(resolveChangedFiles(cwd, baseCommit)).resolves.toEqual([
      normalize(join(cwd, 'committed-del.ts')),
      normalize(join(cwd, 'staged-del.ts')),
      normalize(join(cwd, 'unstaged-del.ts')),
    ]);
  });

  it('includes both old and new paths for staged and committed renames', async () => {
    const cwd = await createGitFixture();
    await writeFile(join(cwd, 'staged-old.ts'), 'export const a = 1;\n');
    await writeFile(join(cwd, 'committed-old.ts'), 'export const b = 2;\n');
    await commitGitChanges(cwd, 'add files for rename');
    const baseCommit = await runGit(cwd, ['rev-parse', 'HEAD']);

    await runGit(cwd, ['mv', 'committed-old.ts', 'committed-new.ts']);
    await commitGitChanges(cwd, 'rename committed file');

    await runGit(cwd, ['mv', 'staged-old.ts', 'staged-new.ts']);

    await expect(resolveChangedFiles(cwd)).resolves.toEqual([
      normalize(join(cwd, 'staged-new.ts')),
      normalize(join(cwd, 'staged-old.ts')),
    ]);
    await expect(resolveChangedFiles(cwd, baseCommit)).resolves.toEqual([
      normalize(join(cwd, 'committed-new.ts')),
      normalize(join(cwd, 'committed-old.ts')),
      normalize(join(cwd, 'staged-new.ts')),
      normalize(join(cwd, 'staged-old.ts')),
    ]);
  });
});
