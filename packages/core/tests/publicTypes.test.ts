import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { LoadConfigOptions } from '@rsbuild/core';
import { dirname, join, resolve } from 'pathe';
import type { CreateRstestOptions } from '../src/api/types';
import type { loadConfig } from '../src/config';
import type {
  BuiltinReporterOptions,
  DotReporterOptions,
  GithubActionsReporterOptions,
  JUnitReporterOptions,
} from '../src/types';
import { withTempDir } from './helpers/tempDir';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const coreDir = resolve(repoRoot, 'packages/core');
const tscBin = resolve(repoRoot, 'node_modules/typescript/bin/tsc');

const linkPackage = (tmpDir: string, pkgName: string, target: string): void => {
  const linkPath = join(tmpDir, 'node_modules', pkgName);
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, 'junction');
};

const moduleResolutions = [
  { moduleResolution: 'Bundler' },
  { moduleResolution: 'NodeNext' },
] as const;

const emitDeclarations = (
  source: string,
  moduleResolution: 'Bundler' | 'NodeNext' = 'Bundler',
): Promise<string> =>
  withTempDir('rstest-core-dts-', (tmpDir) => {
    linkPackage(tmpDir, '@rstest/core', coreDir);
    for (const pkg of ['@rsbuild/core', '@types/chai', '@types/node', 'chai']) {
      const target = [coreDir, repoRoot]
        .map((root) => join(root, 'node_modules', pkg))
        .find((candidate) => existsSync(candidate));
      if (target) {
        linkPackage(tmpDir, pkg, target);
      }
    }

    writeFileSync(
      join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'rstest-dts-consumer', type: 'module' }),
    );
    writeFileSync(join(tmpDir, 'index.ts'), source);
    writeFileSync(
      join(tmpDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: moduleResolution === 'NodeNext' ? 'NodeNext' : 'ESNext',
          moduleResolution,
          strict: true,
          declaration: true,
          emitDeclarationOnly: true,
          outDir: './out',
          skipLibCheck: false,
          types: ['node'],
        },
        include: ['index.ts'],
      }),
    );

    const result = spawnSync(
      process.execPath,
      [tscBin, '--project', join(tmpDir, 'tsconfig.json')],
      {
        encoding: 'utf-8',
      },
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    return readFileSync(join(tmpDir, 'out/index.d.ts'), 'utf-8');
  });

describe('public types and built-in reporter options', () => {
  it('types JUnit, Dot, and GitHub Actions built-in reporter options consistently', () => {
    const junitValid: BuiltinReporterOptions['junit'] = {
      outputPath: './junit.xml',
    };
    const junitTyped: JUnitReporterOptions = junitValid;
    const dotTyped: DotReporterOptions = { summary: false };
    const ghTyped: GithubActionsReporterOptions = {
      annotations: true,
      summary: { maxCharsPerField: 500 },
    };

    const junitInvalid: BuiltinReporterOptions['junit'] = {
      // @ts-expect-error junit reporter only accepts outputPath
      outputFile: './junit.xml',
    };

    expect(junitTyped.outputPath).toBe('./junit.xml');
    expect(dotTyped.summary).toBe(false);
    expect(ghTyped.annotations).toBe(true);
    expect(junitInvalid).toBeDefined();
  });

  it('keeps configLoader aligned with @rsbuild/core LoadConfigOptions', () => {
    type ExactSame<A, B> =
      (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
        ? true
        : false;
    type AssertTrue<T extends true> = T;
    type LoadConfigParams = NonNullable<Parameters<typeof loadConfig>[0]>;
    type Checks = [
      AssertTrue<
        ExactSame<
          CreateRstestOptions['configLoader'],
          LoadConfigOptions['loader']
        >
      >,
      AssertTrue<
        ExactSame<LoadConfigParams['configLoader'], LoadConfigOptions['loader']>
      >,
    ];
    const checks: Checks = [true, true];
    expect(checks).toEqual([true, true]);
  });

  it('emits declarations cleanly for @rstest/core public APIs under declaration + strict', async () => {
    const dts = await emitDeclarations(`
      import {
        beforeAll,
        defineConfig,
        defineInlineProject,
        defineProject,
        describe,
        expect,
        loadConfig,
        registerFileCleanup,
        registerWorkerCleanup,
        rs,
        test,
        type ExpectPollAssertion,
        type FakeTimerInstallOpts,
        type Fixtures,
        type InlineProjectConfig,
        type MatcherState,
        type Mock,
        type MockContext,
        type MockInstance,
        type MockResult,
        type MockSettledResult,
        type NormalizedConfig,
        type ProjectConfig,
        type PromisifyAssertion,
        type ResolvedRstestConfig,
        type RstestConfig,
        type SuiteContext,
        type TestFileResult,
      } from '@rstest/core';

      type JUnitReporterTuple = Extract<
        Extract<RstestConfig['reporters'], unknown[]>[number],
        ['junit', unknown]
      >;
      export const validJUnitTuple: JUnitReporterTuple = [
        'junit',
        { outputPath: './junit.xml' },
      ];
      export const invalidJUnitTuple: JUnitReporterTuple = [
        'junit',
        {
          // @ts-expect-error built-in junit tuple only accepts outputPath
          outputFile: './junit.xml',
        },
      ];
      export const config = defineConfig({
        reporters: [
          ['junit', { outputPath: './junit.xml' }],
          ['./custom-reporter.js', { customOption: 42 }],
        ],
      });
      export const syncTo = () => expect(1).to;
      export const syncBe = () => expect(1).be;
      export const spyCalled = () => expect(rs.fn()).to.have.been.called;
      export const toHaveBeenCalledBefore = () =>
        expect(rs.fn()).toHaveBeenCalledBefore;
      export const toHaveBeenCalledAfter = () =>
        expect(rs.fn()).toHaveBeenCalledAfter;
      export const calledBefore = () => expect(rs.fn()).calledBefore;
      export const calledAfter = () => expect(rs.fn()).calledAfter;
      export const getLoadConfigLoader = (
        opts: NonNullable<Parameters<typeof loadConfig>[0]>,
      ) => opts.configLoader;
      export const snapshotMatcher = () => expect(1).toMatchSnapshot;
      export const inlineSnapshotMatcher = () =>
        expect(1).toMatchInlineSnapshot;
      export const poll = () => expect.poll(() => 1);
      export const typedPoll = (): ExpectPollAssertion<number> =>
        expect.poll(() => 1);
      export const negativePoll = () => expect.poll(() => 1).not;
      export const chainedPoll = () => expect.poll(() => 1).to;
      export const negativeChainedPoll = () => expect.poll(() => 1).to.not;
      export const resolves = () => expect(Promise.resolve(1)).resolves;
      export const typedResolves = (): PromisifyAssertion<Promise<number>> =>
        expect(Promise.resolve(1)).resolves;
      export const negativeResolves = () =>
        expect(Promise.resolve(1)).resolves.not;
      export const chainedResolves = () =>
        expect(Promise.resolve(1)).resolves.to;
      export const negativeChainedResolves = () =>
        expect(Promise.resolve(1)).resolves.to.not;
      export const rejects = () => expect(Promise.reject(new Error())).rejects;
      export const negativeRejects = () =>
        expect(Promise.reject(new Error())).rejects.not;
      export async function verifyChainedAssertions() {
        const first = rs.fn();
        const second = rs.fn();
        expect(1).to.be.a('number');
        expect(1).to.toMatchSnapshot();
        expect(first).toHaveBeenCalledBefore(second);
        expect(second).toHaveBeenCalledAfter(first);
        expect(first).to.have.been.calledBefore(second);
        expect(second).to.have.been.calledAfter(first);
        // @ts-expect-error call-order matchers reject plain functions
        expect(first).toHaveBeenCalledBefore(() => {});
        // @ts-expect-error Chai call-order matchers reject plain functions
        expect(first).to.have.been.calledBefore(() => {});
        await expect(Promise.resolve('hi')).resolves.to.be.a('string');
        await expect.poll(() => 'hi').to.be.a('string');
        await expect.poll(() => 1).to.not.toBe(2);
        // @ts-expect-error toThrow is omitted on ExpectPollAssertion across Chai chains
        await expect.poll(() => 1).to.toThrow();
        // @ts-expect-error toThrow is omitted on ExpectPollAssertion across .not chains
        await expect.poll(() => 1).to.not.toThrow();
        // @ts-expect-error Throw is omitted on ExpectPollAssertion to match runtime poll rejection
        await expect.poll(() => 1).Throw();
        // @ts-expect-error Throw is omitted on ExpectPollAssertion across Chai chains
        await expect.poll(() => 1).to.Throw();
        // @ts-expect-error Throw is omitted on ExpectPollAssertion across .not chains
        await expect.poll(() => 1).to.not.Throw();
      }
      export const cleanupRegistrars = {
        registerFileCleanup,
        registerWorkerCleanup,
      };
      export const project: InlineProjectConfig = defineInlineProject({
        name: 'unit',
      });
      // @ts-expect-error InlineProjectConfig requires name
      export const invalidInlineProject: InlineProjectConfig = {
        root: './apps/web',
      };
      export const projectRejectsGlobalOptions = () => {
        defineProject({
          // @ts-expect-error onlyFailures is global-only
          onlyFailures: true,
        });
        defineProject({
          // @ts-expect-error update is global-only
          update: true,
        });
        defineProject({
          // @ts-expect-error passWithNoTests is global-only
          passWithNoTests: true,
        });
        const badProject: ProjectConfig = {
          // @ts-expect-error global-only options are omitted from ProjectConfig
          onlyFailures: true,
        };
        return badProject;
      };
      export const internalFieldsStrippedFromPublicTypes = (
        normalized: NormalizedConfig,
        resolved: ResolvedRstestConfig,
        fileResult: TestFileResult,
      ) => {
        // @ts-expect-error cliInstances is internal to CLI resolution
        void normalized.browser.cliInstances;
        // @ts-expect-error cliBrowserName is internal to CLI resolution
        void normalized.browser.cliBrowserName;
        // @ts-expect-error cliInstances is internal to CLI resolution
        void resolved.browser?.cliInstances;
        // @ts-expect-error cliBrowserName is internal to CLI resolution
        void resolved.browser?.cliBrowserName;
        // @ts-expect-error coverageRaw is stripped at the pool boundary
        void fileResult.coverageRaw;
        // @ts-expect-error traceEvents is stripped at the pool boundary
        void fileResult.traceEvents;
      };
      export function captureSuiteContext() {
        let saved: SuiteContext | undefined;
        beforeAll((ctx) => {
          saved = ctx;
        });
        return saved;
      }
      export const acceptSuiteContext = (ctx: SuiteContext): SuiteContext =>
        ctx;
      export function makeFakeTimerOpts(now: number) {
        const opts: NonNullable<Parameters<typeof rs.useFakeTimers>[0]> = {
          now,
        };
        return opts;
      }
      rs.setTimerTickMode({ mode: 'interval', delta: 10 });
      // @ts-expect-error The old method name was removed in 1.0.
      rs.setTickMode({ mode: 'manual' });
      export const explicitFakeTimerOpts: FakeTimerInstallOpts = { now: 0 };
      export function getMockContext(mock: MockInstance) {
        return mock.mock;
      }
      export function getMockResults(
        mock: Mock<(a: number) => Promise<string>>,
      ) {
        const ctx: MockContext<(a: number) => Promise<string>> = mock.mock;
        const results: MockResult<Promise<string>>[] = ctx.results;
        const settled: MockSettledResult<string>[] = ctx.settledResults;
        return { ctx, results, settled };
      }
      export function getMatcherState() {
        return expect.getState();
      }
      export const acceptMatcherState = (state: MatcherState): MatcherState =>
        state;
      export function makeHelperOptions() {
        const pollOpts: NonNullable<Parameters<typeof expect.poll>[1]> = {
          timeout: 1000,
          message: 'ready',
        };
        const waitForOpts: Extract<Parameters<typeof rs.waitFor>[1], object> = {
          timeout: 1000,
        };
        const waitUntilOpts: Extract<
          Parameters<typeof rs.waitUntil>[1],
          object
        > = { interval: 50 };
        const mockObjOpts: NonNullable<Parameters<typeof rs.mockObject>[1]> = {
          spy: true,
        };
        return { pollOpts, waitForOpts, waitUntilOpts, mockObjOpts };
      }
      export const testEach = test.each;
      export const describeEach = describe.each;
      export const describeFor = describe.for;
      export function getFixtureEntry<T extends { count: number }>(
        fixtures: Fixtures<T>,
      ) {
        return fixtures.count;
      }
    `);
    expect(dts).not.toContain('/*elided*/');
  });

  it.for(moduleResolutions)(
    'emits declarations cleanly for @rstest/core/api under $moduleResolution',
    async ({ moduleResolution }) => {
      const dts = await emitDeclarations(
        `
        import {
          createRstest,
          ListTestsError,
          PROJECT_LOADER,
          runCLI,
          type CreateRstestOptions,
          type ListedTest,
          type ListOptions,
          type LoadedRstestConfig,
          type LoadProjectConfig,
          type MergeReportsOptions,
          type NormalizedConfig,
          type ProjectContext,
          type RstestConfig,
          type RstestContext,
          type RstestInstance,
          type RunCLIOptions,
          type RunOptions,
          type TestLocation,
          type TestRunResult,
          type WatchOptions,
        } from '@rstest/core/api';

        export const create = (opts?: CreateRstestOptions) =>
          createRstest(opts);
        export const getApiConfigLoader = (opts: CreateRstestOptions) =>
          opts.configLoader;
        export const runCli = (opts?: RunCLIOptions) => runCLI(opts);
        export const loaderSymbol = PROJECT_LOADER;

        export const getListedFiles = (error: ListTestsError) => error.files;
        export const getListUnhandledErrors = (error: ListTestsError) =>
          error.unhandledErrors;
        export const makeListTestsError = (
          files: ConstructorParameters<typeof ListTestsError>[0],
          unhandledErrors: ConstructorParameters<typeof ListTestsError>[1],
        ) => new ListTestsError(files, unhandledErrors);

        export const getContext = (instance: RstestInstance) =>
          instance.context;
        export const getContextConfig = (ctx: RstestContext) => ctx.config;
        export const getConfiguredReporters = (ctx: RstestContext) =>
          ctx.config.reporters;
        export const getContextProjects = (
          ctx: RstestContext,
        ): readonly ProjectContext[] => ctx.projects;

        export const runTests = (
          instance: RstestInstance,
          options?: RunOptions,
        ) => instance.run(options);
        export const watchTests = (
          instance: RstestInstance,
          options?: WatchOptions & RunOptions,
        ) => instance.watch(options);
        export const listTests = (
          instance: RstestInstance,
          options?: ListOptions & RunOptions,
        ) => instance.listTests(options);
        export const mergeReports = (
          instance: RstestInstance,
          options?: MergeReportsOptions,
        ) => instance.mergeReports(options);

        export const getRunResultFields = (result: TestRunResult) => ({
          status: result.status,
          results: result.results,
          testResults: result.testResults,
          summary: result.summary,
          duration: result.duration,
          snapshotSummary: result.snapshotSummary,
          unhandledErrors: result.unhandledErrors,
          coverage: result.coverage,
          rerunTestPaths: result.rerunTestPaths,
          trace: result.trace,
        });

        type CustomReporter = Extract<
          Extract<NormalizedConfig['reporters'], unknown[]>[number],
          { onTestRunEnd?: unknown }
        >;

        export const getReporterHooks = (reporter: CustomReporter) => ({
          onTestFileStart: reporter.onTestFileStart,
          onTestFileReady: reporter.onTestFileReady,
          onTestFileResult: reporter.onTestFileResult,
          onTestSuiteStart: reporter.onTestSuiteStart,
          onTestSuiteResult: reporter.onTestSuiteResult,
          onTestCaseStart: reporter.onTestCaseStart,
          onTestCaseResult: reporter.onTestCaseResult,
          onTestRunStart: reporter.onTestRunStart,
          onTestRunEnd: reporter.onTestRunEnd,
          onUserConsoleLog: reporter.onUserConsoleLog,
          onExit: reporter.onExit,
        });

        export const resolveSourcemap = (
          payload: Parameters<NonNullable<CustomReporter['onTestRunEnd']>>[0],
        ) => payload.getSourcemap('foo.ts');

        export const getRunOptionsNested = (options: RunOptions) => ({
          browser: options.browser,
          output: options.output,
          pool: options.pool,
          coverage: options.coverage,
          source: options.source,
          dev: options.dev,
        });
        export const invalidRunOptions = (): RunOptions[] => [
          {
            // @ts-expect-error testEnvironment only accepts built-in environment names
            testEnvironment: 'invalid',
          },
          {
            // @ts-expect-error pool only accepts built-in pool types
            pool: 'invalid',
          },
          {
            pool: {
              // @ts-expect-error pool.type only accepts built-in pool types
              type: 'invalid',
            },
          },
          {
            pool: {
              // @ts-expect-error pool.execArgv expects string[], not a CLI scalar string
              execArgv: '--conditions=development',
            },
          },
          {
            coverage: {
              // @ts-expect-error coverage provider is derived from CoverageOptions['provider']
              provider: 'invalid',
            },
          },
          {
            coverage: {
              // @ts-expect-error coverage.enabled expects boolean, not a CLI string
              enabled: 'true',
            },
          },
          {
            coverage: {
              // @ts-expect-error coverage.clean expects boolean, not a CLI string
              clean: 'false',
            },
          },
          {
            coverage: {
              // @ts-expect-error coverage.reportOnFailure expects boolean, not a CLI string
              reportOnFailure: 'true',
            },
          },
          {
            coverage: {
              // @ts-expect-error coverage.include expects string[], not a CLI scalar string
              include: 'src/**',
            },
          },
          {
            coverage: {
              // @ts-expect-error coverage.exclude expects string[], not a CLI scalar string
              exclude: 'dist/**',
            },
          },
          {
            coverage: {
              // @ts-expect-error coverage.reporters expects an array, not a CLI scalar string
              reporters: 'html',
            },
          },
        ];
        export const validTypedRunOptions: RunOptions = {
          testEnvironment: 'jsdom',
          pool: {
            type: 'threads',
            execArgv: ['--conditions=development'],
          },
          coverage: {
            enabled: true,
            clean: false,
            reportOnFailure: true,
            include: ['src/**'],
            exclude: ['dist/**'],
            reporters: ['text', ['json', { file: 'coverage.json' }]],
          },
        };
        export const apiInternalFieldsStripped = (
          ctx: RstestContext,
          result: TestRunResult,
        ) => {
          // @ts-expect-error cliInstances is not part of public NormalizedConfig
          void ctx.config.browser.cliInstances;
          // @ts-expect-error cliBrowserName is not part of public NormalizedConfig
          void ctx.config.browser.cliBrowserName;
          const file = result.results[0];
          if (file) {
            // @ts-expect-error coverageRaw is not part of public TestFileResult
            void file.coverageRaw;
            // @ts-expect-error traceEvents is not part of public TestFileResult
            void file.traceEvents;
          }
        };
        type ExactSame<A, B> =
          (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
            ? true
            : false;
        type Assert<T extends true> = T;
        export type RunOptionsLiteralChecks = [
          Assert<
            ExactSame<Extract<RunOptions['reporters'], string>, string> extends false
              ? true
              : false
          >,
          Assert<
            ExactSame<
              Extract<RunOptions['reporters'], string>,
              Extract<RstestConfig['reporters'], string>
            >
          >,
          Assert<
            ExactSame<
              RunOptions['testEnvironment'],
              Extract<RstestConfig['testEnvironment'], string> | undefined
            >
          >,
          Assert<ExactSame<RunOptions['pool'], RstestConfig['pool']>>,
        ];
        export const getListedLocation = (
          item: ListedTest,
        ): TestLocation | undefined => item.location;
        export const getLoadedConfig = (loaded: LoadedRstestConfig) =>
          loaded.content;
        export const callProjectLoader = (loader: LoadProjectConfig) =>
          loader({ dirPath: '/tmp' });
        `,
        moduleResolution,
      );

      expect(dts).not.toContain('/*elided*/');
      expect(dts).toContain('import("@rstest/core").SerializedError');
      expect(dts).toContain('import("@rstest/core").TestRunSummary');
      expect(dts).toContain('import("@rstest/core").Reporter');
    },
  );

  it.for(moduleResolutions)(
    'shares identical type identity and module augmentations across @rstest/core and @rstest/core/api under $moduleResolution',
    async ({ moduleResolution }) => {
      const dts = await emitDeclarations(
        `
        import type {
          BrowserInstanceConfig as CoreBrowserInstanceConfig,
          BrowserName as CoreBrowserName,
          BrowserViewport as CoreBrowserViewport,
          CoverageMapData as CoreCoverageMapData,
          NormalizedConfig as CoreNormalizedConfig,
          RstestConfig as CoreRstestConfig,
          SerializedError as CoreSerializedError,
          SnapshotSummary as CoreSnapshotSummary,
          TaskMeta as CoreTaskMeta,
          TestFileResult as CoreTestFileResult,
          TestResult as CoreTestResult,
          TestResultStatus as CoreTestResultStatus,
          TestRunEndPayload as CoreTestRunEndPayload,
          TestRunStatus as CoreTestRunStatus,
          TestRunSummary as CoreTestRunSummary,
        } from '@rstest/core';
        import type {
          BrowserInstanceConfig as ApiBrowserInstanceConfig,
          BrowserName as ApiBrowserName,
          BrowserViewport as ApiBrowserViewport,
          CoverageMapData as ApiCoverageMapData,
          ListTestsError,
          NormalizedConfig as ApiNormalizedConfig,
          RstestConfig as ApiRstestConfig,
          RstestContext,
          SnapshotSummary as ApiSnapshotSummary,
          TaskMeta as ApiTaskMeta,
          TestResultStatus as ApiTestResultStatus,
          TestRunResult,
          TestRunStatus as ApiTestRunStatus,
        } from '@rstest/core/api';

        declare module '@rstest/core' {
          interface RstestConfig {
            __sharedAugmentationFlag?: boolean;
          }
          interface Reporter {
            __sharedAugmentationHook?: () => void;
          }
        }

        type ExactSame<A, B> =
          (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
            ? true
            : false;
        type AssertTrue<T extends true> = T;

        export type IdentityChecks = [
          AssertTrue<ExactSame<CoreRstestConfig, ApiRstestConfig>>,
          AssertTrue<ExactSame<CoreNormalizedConfig, ApiNormalizedConfig>>,
          AssertTrue<
            ExactSame<CoreBrowserInstanceConfig, ApiBrowserInstanceConfig>
          >,
          AssertTrue<ExactSame<CoreBrowserName, ApiBrowserName>>,
          AssertTrue<ExactSame<CoreBrowserViewport, ApiBrowserViewport>>,
          AssertTrue<ExactSame<CoreCoverageMapData, ApiCoverageMapData>>,
          AssertTrue<ExactSame<CoreSnapshotSummary, ApiSnapshotSummary>>,
          AssertTrue<ExactSame<CoreTaskMeta, ApiTaskMeta>>,
          AssertTrue<ExactSame<CoreTestResultStatus, ApiTestResultStatus>>,
          AssertTrue<ExactSame<CoreTestRunStatus, ApiTestRunStatus>>,
          AssertTrue<
            ExactSame<
              CoreSerializedError,
              ListTestsError['unhandledErrors'][number]
            >
          >,
          AssertTrue<
            ExactSame<CoreTestFileResult, TestRunResult['results'][number]>
          >,
          AssertTrue<
            ExactSame<CoreTestResult, TestRunResult['testResults'][number]>
          >,
          AssertTrue<ExactSame<CoreTestRunSummary, TestRunResult['summary']>>,
          AssertTrue<
            ExactSame<
              Omit<CoreTestRunEndPayload, 'getSourcemap'>,
              Omit<TestRunResult, 'trace'>
            >
          >,
        ];

        export const readAugmented = (
          config: ApiRstestConfig,
          context: RstestContext,
        ): boolean | undefined => {
          const reporters = context.config.reporters;
          const first = Array.isArray(reporters) ? reporters[0] : reporters;
          if (typeof first === 'object' && !Array.isArray(first)) {
            first.__sharedAugmentationHook?.();
            // @ts-expect-error Reporter augmentation does not collapse to any
            first.__nonExistentHook?.();
          }
          // @ts-expect-error RstestConfig augmentation does not collapse to any
          void config.__nonExistentFlag;
          return config.__sharedAugmentationFlag;
        };
        `,
        moduleResolution,
      );

      expect(dts).not.toContain('/*elided*/');
    },
  );

  it.for(moduleResolutions)(
    'declares every Rstest runtime API in global scope via @rstest/core/globals under $moduleResolution',
    async ({ moduleResolution }) => {
      const dts = await emitDeclarations(
        `
        import '@rstest/core/globals';
        import type { Rstest } from '@rstest/core';

        export const declaredGlobals = {
          test, describe, it, expect, assert,
          beforeAll, afterAll, beforeEach, afterEach,
          onTestFinished, onTestFailed, rs, rstest,
        };
        type ExactSame<A, B> =
          (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
            ? true
            : false;
        type AssertTrue<T extends true> = T;
        export type VerifyGlobals = AssertTrue<
          ExactSame<
            Readonly<typeof declaredGlobals>,
            Readonly<Pick<typeof import('@rstest/core'), keyof Rstest>>
          >
        >;
        `,
        moduleResolution,
      );

      expect(dts).not.toContain('/*elided*/');
    },
  );
});
