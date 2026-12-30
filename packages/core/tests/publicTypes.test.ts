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
import { initSpy } from '../src/runtime/api/spy';
import type {
  BuiltinReporterOptions,
  DotReporterOptions,
  GithubActionsReporterOptions,
  JUnitReporterOptions,
  Mock,
  MockClassInstance,
  MockInstance,
} from '../src/types';
import { withTempDir } from './helpers/tempDir';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const coreDir = resolve(repoRoot, 'packages/core');
const tscBin = resolve(repoRoot, 'node_modules/typescript/bin/tsc');

type ExactSame<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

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

  it('infers function and class mocks from rs.fn', () => {
    class Client {
      status = 'idle';
      static create() {
        return new Client('/created');
      }
      constructor(readonly url: string) {}
      connect() {
        return `client ${this.url}`;
      }
    }
    class FakeClient {
      status = 'fake';
      constructor(readonly url: string) {}
      connect() {
        return `fake ${this.url}`;
      }
    }
    const { fn } = initSpy();
    const getText = fn(() => 'text');
    const MockClient = fn(Client);
    const MockMap = fn(Map);
    const client = new MockClient('/a');
    const mapValue: number = new MockMap([['k', 1]]).get('k')!;
    const untyped = fn().mockImplementation(FakeClient);
    const asClassInstance: MockClassInstance<typeof Client> = MockClient;
    const asInstance: MockInstance = MockClient;

    // @ts-expect-error class mocks cannot be invoked without new
    void (() => MockClient('/a'));
    // @ts-expect-error ordinary function mocks keep strict return-type checks
    void (() => getText.mockImplementation(() => {}));
    // @ts-expect-error class mocks reject incompatible factory return types
    void (() => MockClient.mockImplementation(() => 'wrong'));

    const impl = MockClient.getMockImplementation();
    // @ts-expect-error class mock implementation may be a constructor and cannot be bare-called
    void (() => impl?.('/a'));
    const constructed = impl === Client ? new impl('/b') : undefined;
    const chained = MockClient.mockClear().mockImplementation(FakeClient);

    MockClient.mockImplementation(function (this: Client, url: string) {
      this.status = url;
    });
    MockClient.mockImplementationOnce(function (url) {
      this.status = url;
    });
    MockClient.withImplementation(
      function (this: Client, url: string) {
        this.status = url;
      },
      () => {},
    );

    const checks: [
      ExactSame<ReturnType<typeof fn>, Mock>,
      ExactSame<ReturnType<typeof fn<() => string>>, Mock<() => string>>,
      ExactSame<typeof getText, Mock<() => string>>,
      ExactSame<ConstructorParameters<typeof MockClient>, [url: string]>,
      ExactSame<typeof client, Client>,
      ExactSame<typeof constructed, Client | undefined>,
      ExactSame<typeof chained, typeof MockClient>,
    ] = [true, true, true, true, true, true, true];

    expect(checks).toEqual([true, true, true, true, true, true, true]);
    expect(getText()).toBe('text');
    expect(getText.getMockImplementation()?.()).toBe('text');
    expect(client.url).toBe('/a');
    expect(constructed?.url).toBe('/b');
    expect(chained).toBe(MockClient);
    expect(MockClient.create().url).toBe('/created');
    expect(mapValue).toBe(1);
    expect(untyped).toBeDefined();
    expect(asClassInstance).toBe(MockClient);
    expect(asInstance).toBe(MockClient);
  });

  it('emits declarations cleanly for @rstest/core public APIs under declaration + strict', async () => {
    const dts = await emitDeclarations(`
      import {
        beforeAll,
        defineConfig,
        defineInlineProject,
        describe,
        expect,
        loadConfig,
        registerFileCleanup,
        registerWorkerCleanup,
        rs,
        test,
        type BrowserCommand,
        type BrowserCommandContext,
        type BrowserCommandProvider,
        type BrowserInfo,
        type ExpectPollAssertion,
        type FakeTimerInstallOpts,
        type Fixtures,
        type InlineProjectConfig,
        type MatcherState,
        type Mock,
        type MockClassInstance,
        type MockContext,
        type MockImplementation,
        type MockInstance,
        type MockResult,
        type MockSettledResult,
        type NormalizedConfig,
        type ProjectConfig,
        type PromisifyAssertion,
        type ResolvedRstestConfig,
        type RetryConfig,
        type RetryOption,
        type RstestConfig,
        type SerializedError,
        type SuiteContext,
        type TestContext,
        type TestFileInfo,
        type TestFileResult,
        type TestResult,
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
        retry: { count: 2, delay: 100, condition: /ECONNRESET/i },
        reporters: [
          ['junit', { outputPath: './junit.xml' }],
          ['./custom-reporter.js', { customOption: 42 }],
        ],
      });
      export const retryConfigValue: RetryConfig = {
        count: 2,
        delay: 100,
        condition: /timeout/i,
      };
      export const invalidRetryConfig: RetryConfig = {
        count: 2,
        // @ts-expect-error config retry.condition does not accept functions
        condition: (error: SerializedError) => error.message.includes('timeout'),
      };
      export const retryOptionValue: RetryOption = {
        count: 2,
        delay: 50,
        condition: (error) => error.message.includes('timeout'),
      };
      export const registerRetryTest = () => {
        describe('suite', { retry: retryOptionValue }, () => {
          test('case', { retry: { count: 1, condition: /flaky/ } }, () => {});
        });
        rs.setConfig({ retry: retryOptionValue });
      };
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
        const user = { id: 1 };
        expect(user).matchSnapshot('alias');
        expect(user).toMatchSnapshot({ id: expect.any(Number) }, 'user');
        expect(user).toMatchInlineSnapshot('{ "id": 1 }', 'user');
        expect(user).toMatchInlineSnapshot({ id: expect.any(Number) }, '{}', 'user');
        expect(() => {}).toThrowErrorMatchingSnapshot('error');
        expect(() => {}).toThrowErrorMatchingInlineSnapshot('[Error: fail]', 'error');
        await expect('text').toMatchFileSnapshot('./result.txt', 'result');
        const options: import('@rstest/core').DiffSnapshotOptions = {
          expand: false, contextLines: 2, stablePatchmarks: true,
          aAnnotation: 'Before', bAnnotation: 'After',
        };
        expect(1).toMatchDiffSnapshot('1', options, 'type');
        // @ts-expect-error diff snapshots always disable colors
        expect(1).toMatchDiffSnapshot(2, { colors: true });
        // @ts-expect-error poll cannot retry snapshot assertions
        await expect.poll(() => 1).to.toMatchDiffSnapshot(2);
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
        allowOnly: false,
      });
      export const projectAllowOnly: ProjectConfig = {
        allowOnly: true,
      };
      type FakePage = { emulateMedia: (opts: { reducedMotion: string | null }) => Promise<void> };
      type TypedPwCtx = BrowserCommandContext<{ page: FakePage }>;
      export const typedCommandProvider: BrowserCommandProvider<{ page: FakePage }> = {
        name: 'playwright',
        page: { emulateMedia: async () => {} },
        context: {},
        root: {},
        frame: async () => ({}),
      };
      export const typedCommands = {
        async emulate(ctx: TypedPwCtx, mode: 'reduce' | 'no-preference') {
          await ctx.provider.page.emulateMedia({ reducedMotion: mode });
          // Remaining Playwright handles stay discoverable on partially narrowed contexts
          void ctx.provider.context;
          void ctx.provider.root;
          void ctx.provider.frame;
        },
        ping(ctx: BrowserCommandContext) {
          return ctx.projectName;
        },
      } satisfies Record<string, BrowserCommand<TypedPwCtx>>;
      export const browserCommandsConfig = defineConfig({
        browser: {
          enabled: true,
          provider: 'playwright',
          commands: {
            ...typedCommands,
            inlineCommand(ctx, file: string) {
              const rawPage = ctx.provider.page;
              const rawContext = ctx.provider.context;
              const rawRoot = ctx.provider.root;
              const rawFrame = ctx.provider.frame;
              // @ts-expect-error Vitest-style iframe handle does not exist; use root
              void ctx.provider.iframe;
              // @ts-expect-error browser-specific cdp helper is not exposed on ctx.provider
              void ctx.provider.cdp;
              return {
                root: ctx.projectRoot,
                file,
                provider: ctx.provider.name,
                hasHandles: Boolean(rawPage && rawContext && rawRoot && rawFrame),
              };
            },
          },
        },
      });
      export const invalidBrowserCommandsConfig: RstestConfig = {
        browser: {
          enabled: true,
          provider: 'playwright',
          commands: {
            // @ts-expect-error first parameter must be compatible with BrowserCommandContext
            bad(x: number) {
              return x;
            },
          },
        },
      };
      // @ts-expect-error unknown provider handle key (Vitest-style iframe) is rejected
      export type InvalidIframeContext = BrowserCommandContext<{ iframe: unknown }>;
      // @ts-expect-error frame must be an async getter () => Promise<...>
      export type InvalidFrameContext = BrowserCommandContext<{ frame: string }>;
      // @ts-expect-error provider name cannot be overridden in THandles
      export type InvalidNameContext = BrowserCommandContext<{ name: 'other' }>;
      // @ts-expect-error InlineProjectConfig requires name
      export const invalidInlineProject: InlineProjectConfig = {
        root: './apps/web',
      };
      export const invalidProjectGlobals: ProjectConfig[] = [
        // @ts-expect-error onlyFailures is global-only
        { onlyFailures: true },
        // @ts-expect-error update is global-only
        { update: true },
        // @ts-expect-error passWithNoTests is global-only
        { passWithNoTests: true },
      ];
      export const internalFieldsStrippedFromPublicTypes = (
        normalized: NormalizedConfig,
        resolved: ResolvedRstestConfig,
        fileInfo: TestFileInfo,
        fileResult: TestFileResult,
      ) => {
        // @ts-expect-error cliInstances is internal to CLI resolution
        void normalized.browser.cliInstances;
        // @ts-expect-error cliInstances is internal to CLI resolution
        void resolved.browser?.cliInstances;
        // @ts-expect-error coverageRaw is stripped at the pool boundary
        void fileResult.coverageRaw;
        // @ts-expect-error traceEvents is stripped at the pool boundary
        void fileResult.traceEvents;
        const fileInfoBrowser: BrowserInfo | undefined = fileInfo.browser;
        const fileResultBrowser: BrowserInfo | undefined = fileResult.browser;
        return { fileInfoBrowser, fileResultBrowser };
      };
      export const readRepeatCount = (
        ctx: TestContext,
        result: TestResult,
      ): { current: number; final: number | undefined } => ({
        current: ctx.task.repeatCount,
        final: result.repeatCount,
      });
      export function captureSuiteContext() {
        let saved: SuiteContext | undefined;
        beforeAll((ctx) => {
          saved = ctx;
          const project: string = ctx.project;
          const name: string | undefined = ctx.name;
          void project;
          void name;
          // @ts-expect-error SuiteContext does not expose tasks
          void ctx.tasks;
        });
        return saved;
      }
      export const acceptSuiteContext = (ctx: SuiteContext): SuiteContext =>
        ctx;
      export function readRuntimeMetadata(ctx: TestContext) {
        const config = rs.getConfig();
        const project: string = config.project;
        const repeats: number | undefined = config.repeats;
        const taskProject: string | undefined = ctx.task.project;
        rs.setConfig({ repeats: 2 });
        rs.setConfig({
          // @ts-expect-error project is read-only and cannot be set via rs.setConfig
          project: 'other',
        });
        return { project, repeats, taskProject };
      }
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
      export class PublicClient {
        status = 'idle';
        static create() {
          return new PublicClient('/created');
        }
        constructor(readonly url: string) {}
        connect() {
          return this.url;
        }
      }
      export const PublicMockClient = rs.fn(PublicClient);
      export const PublicMockMap = rs.fn(Map);
      export const PublicClassSpy: MockClassInstance<typeof PublicClient> =
        rs.spyOn({ PublicClient }, 'PublicClient');
      export function setupGenericMock<T extends (...args: any[]) => any>(
        m: Mock<T>,
        impl: T,
      ) {
        const calls: Parameters<T>[] = m.mock.calls;
        const instances: ReturnType<T>[] = m.mock.instances;
        const got: ((...args: Parameters<T>) => ReturnType<T>) | undefined =
          m.getMockImplementation();
        m.mockImplementation(impl);
        m.mockImplementationOnce(impl);
        m.withImplementation(impl, () => {});
        return { calls, instances, got };
      }
      export function setupGenericSpy<T extends (...args: any[]) => any>(
        s: MockInstance<T>,
        impl: T,
        ...args: Parameters<T>
      ) {
        const calls: Parameters<T>[] = s.mock.calls;
        const instances: ReturnType<T>[] = s.mock.instances;
        const old = s.getMockImplementation();
        const result: ReturnType<T> | undefined = old?.(...args);
        s.mockImplementation(impl);
        if (old) s.mockImplementation(old);
        s.mockImplementationOnce(impl);
        s.withImplementation(impl, () => {});
        return { calls, instances, old, result };
      }
      export function trackGenericSpy<T extends (...args: any[]) => any>(obj: {
        method: T;
      }) {
        const s = rs.spyOn(obj, 'method');
        const asMockInstance: MockInstance<T> = s;
        const calls: Parameters<T>[] = s.mock.calls;
        const instances: ReturnType<T>[] = s.mock.instances;
        s.mockImplementation((...args) => obj.method(...args));
        return { asMockInstance, calls, instances };
      }
      export function wrapGenericFn<T extends (...args: any[]) => any>(
        fn: T,
        spy: MockInstance<T>,
      ) {
        const wrapped = rs
          .fn<T>()
          .mockImplementation((...args) => fn(...args));
        spy.mockImplementation((...args) => fn(...args));
        spy.mockImplementationOnce((...args) => fn(...args));
        spy.withImplementation(
          (...args) => fn(...args),
          () => {},
        );
        return wrapped;
      }
      export function passGenericMockToSpy<T extends (...args: any[]) => any>(
        m: Mock<T>,
        impl: T,
        ...args: Parameters<T>
      ) {
        return setupGenericSpy(m, impl, ...args);
      }
      export function resetTrackedMock(mock: MockInstance) {
        mock.mockReset();
      }
      export function configureBareMockInstance(m: MockInstance) {
        m.mockImplementation((x) => x);
        m.mockImplementation((x: number) => x + 1);
        m.mockImplementationOnce((x) => x);
        m.withImplementation(
          (x) => x,
          () => {},
        );
        m.mockImplementation(PublicClient);
        // @ts-expect-error non-callable value is rejected
        m.mockImplementation(42);
        // @ts-expect-error non-callable value is rejected
        m.mockImplementationOnce(42);
        // @ts-expect-error non-callable value is rejected
        m.withImplementation(42, () => {});
        const calls: any[][] = m.mock.calls;
        const lastCall: any[] | undefined = m.mock.lastCall;
        const firstUrl = m.mock.calls[0]?.[0]?.url;
        const lengths: number[] = m.mock.calls.map((args) => args.length);
        return { calls, lastCall, firstUrl, lengths };
      }
      export function narrowWithIsMockFunction(value: unknown) {
        if (rs.isMockFunction(value)) {
          value.mockImplementation((x) => x);
          // @ts-expect-error non-callable value is rejected after narrowing
          value.mockImplementation(42);
        }
      }
      export function verifyCallableWithIndexSignature(
        lookup: ((key: string) => number) & Record<string, number>,
      ) {
        const m = rs.fn(lookup);
        const calls: [string][] = m.mock.calls;
        const last: [string] | undefined = m.mock.lastCall;
        const res: number | undefined = m.getMockImplementation()?.('a');
        // @ts-expect-error index signature value type must not leak into mockImplementation
        m.mockImplementation(1);
        return { calls, last, res };
      }
      export function verifyClassMockTypes() {
        const client = new PublicMockClient('/a');
        const created = PublicMockClient.create();
        const mapVal: number = new PublicMockMap([['k', 1]]).get('k')!;
        const fnMock = rs.fn((x: number) => String(x));
        const fnSpy = rs.spyOn({ fn: (x: number) => String(x) }, 'fn');
        const fnSpyRes: string | undefined = fnSpy.getMockImplementation()?.(1);
        const mockedFn = rs.mocked(fnMock);
        const mockedFnDeep = rs.mocked(fnMock, true);
        const mockedFnRes: string = mockedFn(1);
        const mockedFnDeepRes: string = mockedFnDeep(1);
        const fnImpl = fnMock.getMockImplementation();
        const fnRes: string | undefined = fnImpl?.(1);
        const untyped = rs.fn().mockImplementation(PublicClient);
        const asInstance: MockInstance = PublicMockClient;
        const spyAsInstance: MockInstance = PublicClassSpy;
        resetTrackedMock(PublicMockClient);
        resetTrackedMock(PublicClassSpy);
        resetTrackedMock(rs.mockObject({ PublicClient }).PublicClient);
        resetTrackedMock(rs.mocked(PublicClient));
        resetTrackedMock(fnMock);
        resetTrackedMock(fnSpy);
        expect(PublicMockClient).toHaveBeenCalledBefore(PublicClassSpy);
        const implValue: MockImplementation<(x: number) => string> = (x) =>
          String(x);
        const classImplValue: MockImplementation<typeof PublicClient> =
          PublicClient;
        const classSpy = rs.spyOn({ PublicClient }, 'PublicClient');
        const classSpyCalls: [url: string][] = classSpy.mock.calls;
        const classSpyInstances: PublicClient[] = classSpy.mock.instances;
        classSpy.mockImplementation(function (
          this: PublicClient,
          url: string,
        ) {
          this.status = url;
        });
        const classImpl = PublicMockClient.getMockImplementation();

        // @ts-expect-error class mock cannot be invoked without new
        void (() => PublicMockClient('/a'));
        // @ts-expect-error class mock implementation cannot be bare-called without narrowing
        void (() => classImpl?.('/a'));
        // @ts-expect-error ordinary function mock rejects void implementation
        void (() => fnMock.mockImplementation(() => {}));
        // @ts-expect-error rs.mocked(fn) preserves strict return-type checks
        void (() => mockedFn.mockImplementation(() => {}));
        // @ts-expect-error rs.mocked(fn, true) preserves strict return-type checks
        void (() => mockedFnDeep.mockImplementation(() => {}));

        const narrowed =
          classImpl === PublicClient ? new classImpl('/b') : undefined;
        PublicMockClient.mockImplementation(function (
          this: PublicClient,
          url: string,
        ) {
          this.status = url;
        });
        PublicMockClient.mockImplementationOnce(function (url) {
          this.status = url;
        });
        PublicMockClient.withImplementation(
          function (this: PublicClient, url: string) {
            this.status = url;
          },
          () => {},
        );
        return {
          client,
          created,
          mapVal,
          fnSpyRes,
          mockedFnRes,
          mockedFnDeepRes,
          fnRes,
          untyped,
          asInstance,
          spyAsInstance,
          implValue,
          classImplValue,
          classSpy,
          classSpyCalls,
          classSpyInstances,
          narrowed,
        };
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
    'types sync and async test sequencers only at the root under $moduleResolution',
    async ({ moduleResolution }) => {
      await emitDeclarations(
        `
        import { defineConfig, type ProjectConfig, type TestSequencer } from '@rstest/core';

        const sequencer: TestSequencer = (paths) => paths.sort();
        export const syncConfig = defineConfig({ sequence: { sequencer } });
        export const asyncConfig = defineConfig({
          sequence: {
            async sequencer(paths, { projectName }) {
              return projectName === 'unit' ? paths.reverse() : paths;
            },
          },
        });

        export const project: ProjectConfig = {
          sequence: {
            hooks: 'list',
            // @ts-expect-error Only the root config can set a test sequencer.
            sequencer,
          },
        };
        `,
        moduleResolution,
      );
    },
  );

  it.for(moduleResolutions)(
    'infers object rows for tagged templates under $moduleResolution',
    async ({ moduleResolution }) => {
      await emitDeclarations(
        `
        import { describe, test } from '@rstest/core';

        interface Row { value: number }

        test.each\`value\\n\${1}\`('inline', ({ value }: Row) => {
          value.toFixed();
        });
        // @ts-expect-error A template always passes a row object, even with one column.
        test.each\`value\\n\${1}\`('scalar', (row: string) => {});
        test.for\`value\\n\${1}\`('untyped', { retry: 1 }, ({ value }, { expect }) => {
          expect(value).toBe(1);
          // @ts-expect-error An unannotated column is unknown until narrowed.
          value.toFixed();
        });
        describe.each<Row>\`value\\n\${1}\`('explicit', ({ value }) => {
          value.toFixed();
          // @ts-expect-error The explicit row type fixes the column type.
          value.toUpperCase();
        });
        describe.for\`value\\n\${1}\`('inline with options', {}, (row: Row) => {
          row.value.toFixed();
        });
        // @ts-expect-error The options overload also requires an object row.
        describe.for\`value\\n\${1}\`('scalar', {}, (row: string) => {});
        `,
        moduleResolution,
      );
    },
  );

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
          options?: WatchOptions &
            Omit<RunOptions, 'related' | 'changed' | 'shard'>,
        ) => instance.watch(options);
        export const invalidWatchOptions = (instance: RstestInstance) => {
          // @ts-expect-error related is not supported by watch()
          void instance.watch({ related: true });
          // @ts-expect-error changed is not supported by watch()
          void instance.watch({ changed: true });
          // @ts-expect-error shard is not supported by watch()
          void instance.watch({ shard: '1/2' });
        };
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

        export const invalidReporterInternalOption: CustomReporter = {
          // @ts-expect-error flushOutputStreams is internal, not part of public Reporter
          flushOutputStreams: false,
        };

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
        export const invalidCoverageProvider: RunOptions = {
          coverage: {
            // @ts-expect-error coverage provider is derived from CoverageOptions['provider']
            provider: 'invalid',
          },
        };
        export const invalidDeprecatedBrowserRunOption: RunOptions = {
          browser: {
            // @ts-expect-error removed in 1.0; use instances instead
            name: 'chromium',
          },
        };
        export const invalidDeprecatedBrowserConfig: RstestConfig = {
          browser: {
            provider: 'playwright',
            // @ts-expect-error removed in 1.0; use instances instead
            browser: 'chromium',
          },
        };
        type ExactSame<A, B> =
          (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
            ? true
            : false;
        type Assert<T extends true> = T;
        export const runWithCustomReporters = (
          instance: RstestInstance,
          customReporter: CustomReporter,
        ) =>
          instance.run({
            reporters: [customReporter, ['default', { summary: false }]],
          });
        export const mergeWithOverrides = (
          instance: RstestInstance,
          customReporter: CustomReporter,
        ) =>
          instance.mergeReports({
            reporters: [customReporter, ['json', { outputPath: 'out.json' }]],
            coverage: { enabled: true, reporters: ['text'] },
          });
        export type RunOptionsLiteralChecks = [
          Assert<ExactSame<RunOptions['reporters'], RstestConfig['reporters']>>,
          Assert<
            ExactSame<Extract<RunOptions['reporters'], string>, string> extends false
              ? true
              : false
          >,
          Assert<
            ExactSame<
              RunOptions['testEnvironment'],
              Extract<RstestConfig['testEnvironment'], string> | undefined
            >
          >,
          Assert<ExactSame<RunOptions['pool'], RstestConfig['pool']>>,
          Assert<
            ExactSame<
              Exclude<NonNullable<RunOptions['coverage']>, boolean>,
              Omit<NonNullable<RstestConfig['coverage']>, 'thresholds'>
            >
          >,
          Assert<
            ExactSame<ListTestsError['files'][number]['project'], string>
          >,
          Assert<
            ExactSame<MergeReportsOptions['reporters'], RunOptions['reporters']>
          >,
          Assert<
            ExactSame<MergeReportsOptions['coverage'], RunOptions['coverage']>
          >,
        ];
        export const getListedLocation = (
          item: ListedTest,
        ): TestLocation | undefined => item.location;
        export const narrowListedByType = (
          item: ListedTest,
        ):
          | { type: 'file'; testPath: string; project: string; name: undefined }
          | { name: string; fullName: string; parentNames: string[] } => {
          if (item.type === 'file') {
            return {
              type: item.type,
              testPath: item.testPath,
              project: item.project,
              name: item.name,
            };
          }
          return {
            name: item.name,
            fullName: item.fullName,
            parentNames: item.parentNames,
          };
        };
        export const narrowListedByName = (
          item: ListedTest,
        ):
          | { type: 'file'; parentNames: string[] }
          | {
              type: 'suite' | 'case';
              parentNames: string[];
              name: string;
              runMode?: 'skip' | 'todo';
            } => {
          // Matches rstack-editor's direct read before narrowing.
          const parentNames = item.parentNames ?? [];
          if (item.name === undefined) {
            return { type: item.type, parentNames };
          }
          return {
            type: item.type,
            parentNames,
            name: item.name,
            runMode: item.runMode,
          };
        };
        // @ts-expect-error file entries cannot carry a declaration name
        export const invalidListedFile: ListedTest = {
          type: 'file',
          testPath: '/tmp/a.test.ts',
          project: 'rstest',
          name: 'unexpected',
        };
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
          BrowserExpectConfig as CoreBrowserExpectConfig,
          BrowserInfo as CoreBrowserInfo,
          BrowserInstanceConfig as CoreBrowserInstanceConfig,
          BrowserName as CoreBrowserName,
          BrowserViewport as CoreBrowserViewport,
          CoverageMapData as CoreCoverageMapData,
          NormalizedConfig as CoreNormalizedConfig,
          RstestConfig as CoreRstestConfig,
          SerializedError as CoreSerializedError,
          SnapshotSummary as CoreSnapshotSummary,
          TaskMeta as CoreTaskMeta,
          TestAttachment as CoreTestAttachment,
          TestFileInfo as CoreTestFileInfo,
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
          RunOptions,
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
            ExactSame<
              CoreBrowserInfo,
              NonNullable<CoreTestFileInfo['browser']>
            >
          >,
          AssertTrue<
            ExactSame<CoreTestFileResult, TestRunResult['results'][number]>
          >,
          AssertTrue<
            ExactSame<
              CoreBrowserInfo,
              NonNullable<TestRunResult['results'][number]['browser']>
            >
          >,
          AssertTrue<
            ExactSame<CoreTestResult, TestRunResult['testResults'][number]>
          >,
          AssertTrue<
            ExactSame<
              CoreTestAttachment,
              NonNullable<
                TestRunResult['testResults'][number]['attachments']
              >[number]
            >
          >,
          AssertTrue<ExactSame<CoreTestRunSummary, TestRunResult['summary']>>,
          AssertTrue<
            ExactSame<
              Omit<CoreTestRunEndPayload, 'getSourcemap'>,
              Omit<TestRunResult, 'trace'>
            >
          >,
          AssertTrue<
            ExactSame<CoreBrowserInstanceConfig['name'], string | undefined>
          >,
          AssertTrue<
            ExactSame<
              Parameters<
                NonNullable<
                  NonNullable<
                    CoreBrowserExpectConfig['toMatchScreenshot']
                  >['resolveScreenshotPath']
                >
              >[0]['instanceName'],
              string
            >
          >,
        ];

        export const namedBrowserRunOptions: RunOptions = {
          browser: { instances: ['chromium', 'mobile'] },
        };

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

        expect('draft').toMatchDiffSnapshot('published');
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
