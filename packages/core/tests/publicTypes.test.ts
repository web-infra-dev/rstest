import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'pathe';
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
      JSON.stringify({ name: 'dts-consumer', private: true, type: 'module' }),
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
          isolatedModules: true,
          verbatimModuleSyntax: true,
          outDir: './out',
          rootDir: '.',
          skipLibCheck: true,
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

const extractTopLevelDeclaredNames = (dts: string): Set<string> => {
  const names = new Set<string>();
  const re =
    /(?:^|\*\/\s+)(?:export\s+)?declare\s+(?:interface|type|class|function|const|let|var|enum)\s+([A-Za-z_$][\w$]*)\b/gm;
  for (const match of dts.matchAll(re)) {
    names.add(match[1]!);
  }
  return names;
};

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

  it('emits declarations cleanly for @rstest/core public APIs under declaration + strict', async () => {
    const dts = await emitDeclarations(`
      import {
        beforeAll,
        defineConfig,
        defineInlineProject,
        describe,
        expect,
        registerFileCleanup,
        registerWorkerCleanup,
        rs,
        test,
        type ExpectPollAssertion,
        type FakeTimerInstallOpts,
        type Fixtures,
        type MatcherState,
        type Mock,
        type MockInstance,
        type PromisifyAssertion,
        type RstestConfig,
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
        expect(1).to.be.a('number');
        expect(1).to.toMatchSnapshot();
        await expect(Promise.resolve('hi')).resolves.to.be.a('string');
        await expect.poll(() => 'hi').to.be.a('string');
        await expect.poll(() => 1).to.not.toBe(2);
        // @ts-expect-error toThrow is omitted on ExpectPollAssertion across Chai chains
        await expect.poll(() => 1).to.toThrow();
        // @ts-expect-error toThrow is omitted on ExpectPollAssertion across .not chains
        await expect.poll(() => 1).to.not.toThrow();
      }
      export const cleanupRegistrars = {
        registerFileCleanup,
        registerWorkerCleanup,
      };
      export const project = defineInlineProject({
        name: 'unit',
      });
      export function captureSuiteContext() {
        let saved: Parameters<Parameters<typeof beforeAll>[0]>[0] | undefined;
        beforeAll((ctx) => {
          saved = ctx;
        });
        return saved;
      }
      export function makeFakeTimerOpts(now: number) {
        const opts: NonNullable<Parameters<typeof rs.useFakeTimers>[0]> = {
          now,
        };
        return opts;
      }
      export const explicitFakeTimerOpts: FakeTimerInstallOpts = { now: 0 };
      export function getMockContext(mock: MockInstance) {
        return mock.mock;
      }
      export function getMockResults(
        mock: Mock<(a: number) => Promise<string>>,
      ) {
        return {
          ctx: mock.mock,
          results: mock.mock.results,
          settled: mock.mock.settledResults,
        };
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

  it('shares main-entry declarations with @rstest/core/api instead of duplicating them', () => {
    const indexDts = readFileSync(join(coreDir, 'dist/index.d.ts'), 'utf-8');
    const apiDts = readFileSync(join(coreDir, 'dist/api/index.d.ts'), 'utf-8');

    expect(indexDts).not.toMatch(/from\s+['"]@rstest\/core['"]/);
    expect(apiDts).toMatch(
      /^import type \{[^}]+\} from ['"]@rstest\/core['"];/m,
    );
    expect(apiDts).not.toMatch(
      /^import\s+(?!type\b)[^;]+from\s+['"]@rstest\/core['"]/m,
    );

    const indexDecls = extractTopLevelDeclaredNames(indexDts);
    const apiDecls = extractTopLevelDeclaredNames(apiDts);
    const duplicated = [...apiDecls].filter((name) => indexDecls.has(name));
    expect(duplicated).toEqual([]);
  });

  it.each(['Bundler', 'NodeNext'] as const)(
    'emits declarations cleanly for @rstest/core/api under %s without re-exporting main-entry types',
    async (moduleResolution) => {
      const dts = await emitDeclarations(
        `
        import {
          createRstest,
          ListTestsError,
          PROJECT_LOADER,
          runCLI,
          type BrowserInstanceConfig,
          type BrowserName,
          type BrowserViewport,
          type CoverageMapData,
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
          type RstestWatcher,
          type RunCLIOptions,
          type RunOptions,
          type SnapshotSummary,
          type TaskMeta,
          type TestLocation,
          type TestResultStatus,
          type TestRunResult,
          type TestRunStatus,
          type WatchOptions,
        } from '@rstest/core/api';

        export async function driveApi(
          opts?: CreateRstestOptions,
          runOpts?: RunOptions,
        ) {
          const rstest = await createRstest(opts);
          const result = await rstest.run(runOpts);
          const listed = await rstest.listTests({ includeSuites: true });
          const merged = await rstest.mergeReports({ cleanup: true });
          const watcher = await rstest.watch({
            onResult: (r) => {
              void r.rerunTestPaths;
            },
          });
          return {
            rstest,
            context: rstest.context,
            config: rstest.context.config,
            reporters: rstest.context.config.reporters,
            result,
            summary: result.summary,
            results: result.results,
            testResults: result.testResults,
            duration: result.duration,
            snapshotSummary: result.snapshotSummary,
            unhandledErrors: result.unhandledErrors,
            coverage: result.coverage,
            status: result.status,
            trace: result.trace,
            listed,
            location: listed[0]?.location,
            merged,
            watcher,
            outputOpt: runOpts?.output,
            browserOpt: runOpts?.browser,
          };
        }

        export function inspectListError(err: ListTestsError) {
          return {
            files: err.files,
            unhandledErrors: err.unhandledErrors,
          };
        }

        export function makeHostConfig(
          loader: LoadProjectConfig,
          loaded: LoadedRstestConfig,
          cli: RunCLIOptions,
        ) {
          void runCLI;
          return {
            [PROJECT_LOADER]: loader,
            loaded,
            cli,
          };
        }

        export function extractReporterHooks(
          reporter: Extract<
            RstestContext['config']['reporters'],
            { onTestRunEnd?: unknown }
          >,
        ) {
          return {
            reporter,
            onTestFileStart: reporter.onTestFileStart,
            onTestFileResult: reporter.onTestFileResult,
            onTestSuiteStart: reporter.onTestSuiteStart,
            onTestSuiteResult: reporter.onTestSuiteResult,
            onTestCaseStart: reporter.onTestCaseStart,
            onTestRunStart: reporter.onTestRunStart,
            onTestRunEnd: reporter.onTestRunEnd,
            onUserConsoleLog: reporter.onUserConsoleLog,
          };
        }

        export type ReexportedApiTypes = [
          BrowserInstanceConfig,
          BrowserName,
          BrowserViewport,
          CoverageMapData,
          ListedTest,
          ListOptions,
          MergeReportsOptions,
          NormalizedConfig,
          ProjectContext,
          RstestConfig,
          RstestContext,
          RstestInstance,
          RstestWatcher,
          SnapshotSummary,
          TaskMeta,
          TestLocation,
          TestResultStatus,
          TestRunResult,
          TestRunStatus,
          WatchOptions,
        ];
      `,
        moduleResolution,
      );

      expect(dts).not.toContain('/*elided*/');
      expect(dts).toContain('import("@rstest/core").TestRunSummary');
      expect(dts).toContain('import("@rstest/core").TestFileResult');
      expect(dts).toContain('import("@rstest/core").SerializedError');
      expect(dts).toContain('import("@rstest/core").Reporter');
      expect(dts).toContain('import("@rsbuild/core").OutputConfig');
    },
  );

  it.each(['Bundler', 'NodeNext'] as const)(
    'shares symbol identity and module augmentations between @rstest/core and @rstest/core/api under %s',
    async (moduleResolution) => {
      const combinedDts = await emitDeclarations(
        `
        import type {
          CoverageMapData as ApiCoverageMapData,
          NormalizedConfig as ApiNormalizedConfig,
          RstestConfig as ApiConfig,
          RstestContext,
          SnapshotSummary as ApiSnapshotSummary,
          TestRunResult,
        } from '@rstest/core/api';
        import type {
          CoverageMapData as MainCoverageMapData,
          NormalizedConfig as MainNormalizedConfig,
          Reporter,
          RstestConfig as MainConfig,
          SerializedError,
          SnapshotSummary as MainSnapshotSummary,
          TestFileResult,
          TestRunSummary,
        } from '@rstest/core';

        declare module '@rstest/core' {
          interface TestRunSummary {
            __augmentedSummaryTag?: string;
          }
          interface Reporter {
            __augmentedReporterHook?: () => number;
          }
        }

        type ExactEqual<A, B> =
          (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
            ? true
            : false;

        export const configIdentical: ExactEqual<ApiConfig, MainConfig> = true;
        export const normalizedIdentical: ExactEqual<
          ApiNormalizedConfig,
          MainNormalizedConfig
        > = true;
        export const summaryIdentical: ExactEqual<
          TestRunResult['summary'],
          TestRunSummary
        > = true;
        export const resultsIdentical: ExactEqual<
          TestRunResult['results'],
          TestFileResult[]
        > = true;
        export const errorsIdentical: ExactEqual<
          TestRunResult['unhandledErrors'],
          SerializedError[]
        > = true;
        export const snapshotIdentical: ExactEqual<
          ApiSnapshotSummary,
          MainSnapshotSummary
        > = true;
        export const coverageIdentical: ExactEqual<
          ApiCoverageMapData,
          MainCoverageMapData
        > = true;

        export function readAugmentedSummary(
          res: TestRunResult,
        ): string | undefined {
          return res.summary.__augmentedSummaryTag;
        }

        export function readAugmentedReporter(
          ctx: RstestContext,
        ): number | undefined {
          const reporters = ctx.config.reporters;
          const firstReporter = Array.isArray(reporters)
            ? reporters[0]
            : reporters;
          if (
            typeof firstReporter === 'object' &&
            !Array.isArray(firstReporter)
          ) {
            const reporter: Reporter = firstReporter;
            return reporter.__augmentedReporterHook?.();
          }
          return undefined;
        }
      `,
        moduleResolution,
      );
      expect(combinedDts).not.toContain('/*elided*/');

      const apiOnlyAugmentDts = await emitDeclarations(
        `
        import type { TestRunResult } from '@rstest/core/api';

        declare module '@rstest/core' {
          interface TestRunSummary {
            __apiOnlyAugmentFlag?: boolean;
          }
        }

        export function readApiOnlyAugment(
          res: TestRunResult,
        ): boolean | undefined {
          return res.summary.__apiOnlyAugmentFlag;
        }
      `,
        moduleResolution,
      );
      expect(apiOnlyAugmentDts).not.toContain('/*elided*/');
    },
  );
});
