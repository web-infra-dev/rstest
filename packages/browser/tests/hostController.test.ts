import { describe, expect, it, rs } from '@rstest/core';
import type { BrowserInstanceConfig, TestFileInfo } from '@rstest/core';
import {
  createFileCleanupTimeoutResult,
  type InternalContext,
  type InternalProjectContext,
  type RawTestFileInfo,
  type RawTestFileResult,
  type TestFileResult,
} from '@rstest/core/internal/browser';
import {
  buildBrowserRuntimeRows as actualBuildBrowserRuntimeRows,
  getBrowserProjects as actualGetBrowserProjects,
} from '../src/browserRsbuild' with { rstest: 'importActual' };
import {
  type BrowserRuntime,
  createBrowserRuntime,
  resolveProjectEntries,
} from '../src/browserRsbuild';
import { createHeadlessScheduler } from '../src/headlessScheduler';
import { runBrowserController } from '../src/hostController';
import { DISPATCH_NAMESPACE_RUNNER, getFileTaskId } from '../src/protocol';
import { makeSkippedFileResult } from '../src/schedulerSeam';

rs.mock('../src/browserRsbuild', () => ({
  buildBrowserRuntimeRows: actualBuildBrowserRuntimeRows,
  getBrowserProjects: actualGetBrowserProjects,
  createBrowserRuntime: rs.fn(),
  destroyBrowserRuntime: rs.fn(async () => {}),
  resolveProjectEntries: rs.fn(),
}));

rs.mock('../src/headlessScheduler', () => ({
  createHeadlessScheduler: rs.fn(),
}));

const mockCreateBrowserRuntime = rs.mocked(createBrowserRuntime);
const mockResolveProjectEntries = rs.mocked(resolveProjectEntries);
const mockedCreateHeadlessScheduler = rs.mocked(createHeadlessScheduler);

const makeBrowserProject = (
  name: string,
  instances?: BrowserInstanceConfig[],
): InternalProjectContext =>
  ({
    name,
    rootPath: `/workspace/${name}`,
    environmentName: name,
    normalizedConfig: {
      name,
      testTimeout: 5_000,
      sequence: { hooks: 'stack', setupFiles: 'list' },
      disableConsoleIntercept: false,
      silent: false,
      plugins: [],
      browser: {
        enabled: true,
        provider: 'playwright',
        headless: true,
        screenshotFailures: { clean: false },
        providerOptions: {},
        ...(instances ? { instances } : {}),
      },
    },
  }) as unknown as InternalProjectContext;

const makeRawFileResult = (
  project: string,
  testPath: string,
  overrides: Partial<RawTestFileResult> = {},
): RawTestFileResult => ({
  testId: getFileTaskId(testPath),
  status: 'passed',
  name: '',
  testPath,
  project,
  results: [],
  ...overrides,
});

describe('runBrowserController browser metadata', () => {
  it('attaches structured browser identity across file start, ready, and normal/synthetic results', async () => {
    const webProject = makeBrowserProject('web');
    const appProject = makeBrowserProject('app', [
      { browserName: 'firefox' },
      { name: 'mobile', browserName: 'chromium' },
    ]);

    const projectEntries = [
      {
        project: webProject,
        testFiles: ['/workspace/web/a.test.ts'],
        setupFiles: [],
        virtualModules: {},
      },
      {
        project: appProject,
        testFiles: [
          '/workspace/app/main.test.ts',
          '/workspace/app/bailed.test.ts',
          '/workspace/app/timeout.test.ts',
        ],
        setupFiles: [],
        virtualModules: {},
      },
    ];

    mockResolveProjectEntries.mockResolvedValue(projectEntries);
    mockCreateBrowserRuntime.mockImplementation(
      async ({
        launchSpecs,
        tempDir,
      }: {
        launchSpecs: BrowserRuntime['launchSpecs'];
        tempDir: string;
      }) =>
        ({
          projectEntries,
          launchSpecs,
          projectServers: new Map(),
          containerServer: { origin: 'http://127.0.0.1:4000' },
          dispatchHandlers: new Map(),
          setContainerOptions: () => {},
          watchState: {},
          launchPool: {},
          tempDir,
        }) as unknown as BrowserRuntime,
    );

    mockedCreateHeadlessScheduler.mockImplementation(
      async ({ createDispatchRouter, handlers }) => {
        const router = createDispatchRouter();

        const dispatchRunner = async (
          requestId: string,
          method: 'file-start' | 'file-ready' | 'file-complete',
          args: unknown,
        ) => {
          const response = await router.dispatch({
            requestId,
            namespace: DISPATCH_NAMESPACE_RUNNER,
            method,
            args,
          });
          expect(response.error).toBeUndefined();
        };

        await dispatchRunner('req-web-start', 'file-start', {
          testPath: '/workspace/web/a.test.ts',
          projectName: 'web',
          instanceName: 'chromium',
        });
        await dispatchRunner('req-web-ready', 'file-ready', {
          testId: getFileTaskId('/workspace/web/a.test.ts'),
          testPath: '/workspace/web/a.test.ts',
          project: 'web',
          tests: [],
        } satisfies RawTestFileInfo);
        await dispatchRunner(
          'req-web-a',
          'file-complete',
          makeRawFileResult('web', '/workspace/web/a.test.ts'),
        );
        await dispatchRunner(
          'req-app-firefox',
          'file-complete',
          makeRawFileResult('app (firefox)', '/workspace/app/main.test.ts'),
        );
        await dispatchRunner('req-app-mobile-start', 'file-start', {
          testPath: '/workspace/app/main.test.ts',
          projectName: 'app',
          instanceName: 'mobile',
        });
        await dispatchRunner('req-app-mobile-ready', 'file-ready', {
          testId: getFileTaskId('/workspace/app/main.test.ts'),
          testPath: '/workspace/app/main.test.ts',
          project: 'app (mobile)',
          // Host must overwrite any client-supplied browser metadata.
          browser: {
            name: 'webkit',
            provider: 'spoofed',
            instanceName: 'spoofed',
          },
          tests: [],
        } satisfies RawTestFileInfo);
        await dispatchRunner(
          'req-app-mobile',
          'file-complete',
          makeRawFileResult('app (mobile)', '/workspace/app/main.test.ts', {
            // Host must overwrite any client-supplied browser metadata.
            browser: {
              name: 'webkit',
              provider: 'spoofed',
              instanceName: 'spoofed',
            },
          }),
        );
        await handlers.handleTestFileComplete(
          makeSkippedFileResult(
            '/workspace/app/bailed.test.ts',
            'app (mobile)',
          ),
        );
        await handlers.handleTestFileComplete(
          createFileCleanupTimeoutResult({
            message: 'File fixture cleanup timed out',
            projectName: 'app (firefox)',
            testPath: '/workspace/app/timeout.test.ts',
          }),
        );

        return {
          testTime: 5,
          runScope: async () => [],
        };
      },
    );

    const startedFiles: TestFileInfo[] = [];
    const readyFiles: TestFileInfo[] = [];
    const reportedFiles: TestFileResult[] = [];
    const context = {
      command: 'run',
      rootPath: '/workspace',
      projects: [webProject, appProject],
      reporters: [
        {
          onTestFileStart(file: TestFileInfo) {
            startedFiles.push(file);
          },
          onTestFileReady(file: TestFileInfo) {
            readyFiles.push(file);
          },
          onTestFileResult(file: TestFileResult) {
            reportedFiles.push(file);
          },
        },
      ],
      normalizedConfig: {
        sequence: webProject.normalizedConfig.sequence,
        output: { distPath: { root: 'dist/.rstest-temp' } },
      },
      snapshotManager: {
        options: { updateSnapshot: 'none' },
        add: () => {},
      },
      stateManager: {
        onTestFileStart: () => {},
        onTestCaseStart: () => {},
        onTestCaseResult: () => {},
        onTestFileResult: () => {},
        getCountOfFailedTests: () => 0,
      },
      updateReporterResultState: () => {},
    } as unknown as InternalContext;

    const runResult = await runBrowserController(context, {
      projects: [webProject, appProject],
    });

    const summary = reportedFiles.map((file) => ({
      project: file.project,
      testPath: file.testPath,
      status: file.status,
      browser: file.browser,
    }));

    expect(summary).toEqual([
      {
        project: 'web',
        testPath: '/workspace/web/a.test.ts',
        status: 'passed',
        browser: {
          name: 'chromium',
          provider: 'playwright',
          instanceName: 'chromium',
        },
      },
      {
        project: 'app (firefox)',
        testPath: '/workspace/app/main.test.ts',
        status: 'passed',
        browser: {
          name: 'firefox',
          provider: 'playwright',
          instanceName: 'firefox',
        },
      },
      {
        project: 'app (mobile)',
        testPath: '/workspace/app/main.test.ts',
        status: 'passed',
        browser: {
          name: 'chromium',
          provider: 'playwright',
          instanceName: 'mobile',
        },
      },
      {
        project: 'app (mobile)',
        testPath: '/workspace/app/bailed.test.ts',
        status: 'skipped',
        browser: {
          name: 'chromium',
          provider: 'playwright',
          instanceName: 'mobile',
        },
      },
      {
        project: 'app (firefox)',
        testPath: '/workspace/app/timeout.test.ts',
        status: 'failed',
        browser: {
          name: 'firefox',
          provider: 'playwright',
          instanceName: 'firefox',
        },
      },
    ]);

    const expectedFileInfos = [
      {
        project: 'web',
        testPath: '/workspace/web/a.test.ts',
        browser: {
          name: 'chromium',
          provider: 'playwright',
          instanceName: 'chromium',
        },
      },
      {
        project: 'app (mobile)',
        testPath: '/workspace/app/main.test.ts',
        browser: {
          name: 'chromium',
          provider: 'playwright',
          instanceName: 'mobile',
        },
      },
    ];
    expect(
      startedFiles.map(({ project, testPath, browser }) => ({
        project,
        testPath,
        browser,
      })),
    ).toEqual(expectedFileInfos);
    expect(
      readyFiles.map(({ project, testPath, browser }) => ({
        project,
        testPath,
        browser,
      })),
    ).toEqual(expectedFileInfos);

    expect(runResult?.results).toEqual(reportedFiles);
    expect(startedFiles[1]?.browser).not.toBe(readyFiles[1]?.browser);
    expect(readyFiles[1]?.browser).not.toBe(reportedFiles[2]?.browser);
    expect(reportedFiles[2]?.browser).not.toBe(reportedFiles[3]?.browser);
  });
});
