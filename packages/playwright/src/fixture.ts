import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { clearTimeout, setTimeout } from 'node:timers';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  afterAll as rstestAfterAll,
  afterEach as rstestAfterEach,
  beforeAll as rstestBeforeAll,
  beforeEach as rstestBeforeEach,
  describe as rstestDescribe,
  expect as rstestExpect,
  registerWorkerCleanup,
  rstest,
  test as base,
} from '@rstest/core';
import type {
  FixtureLifecycle,
  FileFixtureOptions,
  WorkerFixtureOptions,
  Fixtures,
  TestAPIs,
  TestForFn,
  TestOptions,
  Use,
} from '@rstest/core';
import type { TestContext } from '@rstest/core';
import { chromium, request as playwrightRequest } from 'playwright';
import { withPlaywrightExpect } from './expect';
import type {
  APIRequestContext,
  Browser,
  BrowserContext,
  BrowserContextOptions,
  BrowserType,
  LaunchOptions,
  Page,
} from 'playwright';
import { getPlaywrightConfig } from './config';

export type PlaywrightBrowserName = 'chromium';

export type PlaywrightRequestOptions = Parameters<
  typeof playwrightRequest.newContext
>[0];

export type PlaywrightDebugOptions = {
  /**
   * Run the browser in headed mode and slow down Playwright operations.
   *
   * @default false
   */
  enabled?: boolean;
  /**
   * Time to slow down Playwright operations in milliseconds.
   *
   * @default 100
   */
  slowMo?: number;
  /**
   * Open Chromium DevTools for each tab.
   *
   * @default true
   */
  devtools?: boolean;
  /**
   * Pause the page automatically when the test fails in debug mode.
   *
   * @default true
   */
  pauseOnFailure?: boolean;
};

export type PlaywrightTraceMode =
  'off' | 'on' | 'retain-on-failure' | 'on-first-retry' | 'on-all-retries';

export type PlaywrightTraceOptions = {
  /**
   * When to save a Playwright trace.
   *
   * @default 'off'
   */
  mode?: PlaywrightTraceMode;
  /**
   * Directory where trace artifacts are written.
   *
   * @default '<projectRoot>/.rstest/playwright-traces'
   */
  outputDir?: string;
  /**
   * Capture screenshots in the Playwright trace.
   *
   * @default true
   */
  screenshots?: boolean;
  /**
   * Capture DOM snapshots in the Playwright trace.
   *
   * @default true
   */
  snapshots?: boolean;
  /**
   * Capture test source files in the Playwright trace.
   *
   * @default true
   */
  sources?: boolean;
  /**
   * Print the `playwright show-trace` command after saving a trace.
   *
   * @default true
   */
  print?: boolean;
  /**
   * Generate AI-readable `trace-summary.json` and `debug.md` files next to
   * `trace.zip`.
   *
   * @default true
   */
  summary?: boolean;
};

export type PlaywrightServeOptions = {
  /** Host used by the static server. */
  host?: string;
  /** Port used by the static server. Uses a random free port by default. */
  port?: number;
  /** Extra response headers for static files. */
  headers?: Record<string, string>;
  /**
   * Keep the server alive in debug mode so the page remains available for inspection.
   *
   * @default true
   */
  keepAliveOnDebug?: boolean;
};

export type PlaywrightServe = (
  entry: string,
  options?: PlaywrightServeOptions,
) => Promise<PlaywrightServeResult>;

export type PlaywrightServeResult = {
  /** Server URL used by `page.goto()`. */
  url: string;
  /** Stop the server after the test, unless debug keep-alive is enabled. */
  close: () => Promise<void> | void;
};

export type PlaywrightOptions = {
  /**
   * Browser engine to launch.
   *
   * @default 'chromium'
   */
  browserName?: PlaywrightBrowserName;
  /** Options passed to `browserType.launch()`. */
  launchOptions?: LaunchOptions;
  /** Options passed to `browser.newContext()`. */
  contextOptions?: BrowserContextOptions;
  /** Options passed to `request.newContext()`. */
  requestOptions?: PlaywrightRequestOptions;
  /** Convenience options for local headed debugging. */
  debug?: boolean | PlaywrightDebugOptions;
  /** Capture Playwright trace artifacts for browser debugging. */
  trace?: PlaywrightTraceMode | PlaywrightTraceOptions;
};

export type PlaywrightFixture = {
  /** Playwright fixture options used by the current test. */
  playwright: PlaywrightOptions;
  /** Shared Playwright browser for the worker. */
  browser: Browser;
  /** Isolated browser context created for each test that uses it. */
  context: BrowserContext;
  /** Isolated page created for each test that uses it. */
  page: Page;
  /** Isolated API request context created for each test that uses it. */
  request: APIRequestContext;
  /** Start a static server from inside the test and clean it up automatically. */
  serve: PlaywrightServe;
};

export type PlaywrightUse<T> = Use<T>;

const DEFAULT_BROWSER_NAME = 'chromium' satisfies PlaywrightBrowserName;

const DEBUG_ENV = 'PWDEBUG';
const PAUSE_ENV = 'RSTEST_PLAYWRIGHT_PAUSE';
const TRACE_ENV = 'RSTEST_PLAYWRIGHT_TRACE';
const TRACE_OUTPUT_DIR_ENV = 'RSTEST_PLAYWRIGHT_TRACE_OUTPUT_DIR';
const DEBUG_PAUSE_TIMEOUT = 24 * 60 * 60 * 1000;
const DEFAULT_STATIC_SERVER_HOST = '127.0.0.1';
const DEFAULT_TRACE_OUTPUT_DIR = join('.rstest', 'playwright-traces');
const TEST_EACH_CONTEXT_SYMBOL = Symbol.for('rstest.test.each.context');
const ON_TEST_FINALIZED_SYMBOL = Symbol.for('rstest.test.onFinalized');

type OnTestFinalized = (
  fn: Parameters<TestContext['onTestFinished']>[0],
  timeout?: number,
) => boolean;

const getOnTestFinalized = (
  task: TestContext['task'],
): OnTestFinalized | undefined => {
  const value: unknown = Reflect.get(task, ON_TEST_FINALIZED_SYMBOL);
  return typeof value === 'function' ? (value as OnTestFinalized) : undefined;
};

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
};

const browserCache = new Map<string, Promise<Browser>>();
let activeBrowserFixtureCount = 0;
let browserCleanupPromise: Promise<void> | undefined;
let browserCleanupRequested = false;
let browserWorkerCleanupRegistered = false;

const browserTypes = {
  chromium,
} satisfies Record<PlaywrightBrowserName, BrowserType>;

const withCleanupTimeout = async <T>(
  name: string,
  cleanup: () => Promise<T>,
  timeout = rstest.getConfig().hookTimeout,
): Promise<T> => {
  if (timeout === 0 || timeout === Infinity) {
    return cleanup();
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      cleanup(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Playwright ${name} timed out in ${timeout}ms`));
        }, timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export const getDebugOptions = (
  debug: PlaywrightOptions['debug'],
): PlaywrightDebugOptions | undefined => {
  const normalizedDebug = debug ?? Boolean(process.env[DEBUG_ENV]);

  if (
    !normalizedDebug ||
    (typeof normalizedDebug !== 'boolean' && normalizedDebug.enabled === false)
  ) {
    return;
  }

  return typeof normalizedDebug === 'boolean' ? {} : normalizedDebug;
};

const isDebugEnabled = (debug: PlaywrightOptions['debug']) =>
  getDebugOptions(debug) !== undefined;

const shouldPauseOnFailure = (playwright: PlaywrightOptions) => {
  const debugOptions = getDebugOptions(playwright.debug);

  if (!debugOptions) {
    return false;
  }

  if (process.env[PAUSE_ENV] === 'false') {
    return false;
  }

  return debugOptions.pauseOnFailure ?? true;
};

const normalizeTraceOptions = (
  trace: PlaywrightOptions['trace'],
): Required<Omit<PlaywrightTraceOptions, 'outputDir'>> & {
  outputDir?: string;
} => {
  const traceOptions: PlaywrightTraceOptions | undefined =
    trace === undefined
      ? getEnvTraceOptions()
      : typeof trace === 'string'
        ? { mode: trace }
        : trace;

  return {
    mode: traceOptions?.mode ?? 'off',
    outputDir: traceOptions?.outputDir,
    screenshots: traceOptions?.screenshots ?? true,
    snapshots: traceOptions?.snapshots ?? true,
    sources: traceOptions?.sources ?? true,
    print: traceOptions?.print ?? true,
    summary: traceOptions?.summary ?? true,
  };
};

const normalizeTraceMode = (
  mode: string | undefined,
): PlaywrightTraceMode | undefined => {
  return mode === 'on' ||
    mode === 'off' ||
    mode === 'retain-on-failure' ||
    mode === 'on-first-retry' ||
    mode === 'on-all-retries'
    ? mode
    : undefined;
};

const getEnvTraceOptions = (): PlaywrightTraceOptions | undefined => {
  const mode = normalizeTraceMode(process.env[TRACE_ENV]);

  if (!mode) {
    return;
  }

  return {
    mode,
    outputDir: process.env[TRACE_OUTPUT_DIR_ENV],
  };
};

const getTraceArtifacts = (
  playwright: PlaywrightOptions,
  task: TestContext['task'],
) => {
  const options = normalizeTraceOptions(playwright.trace);

  if (!shouldCaptureTrace(options.mode, task.retryCount)) {
    return;
  }

  const projectRoot = task.projectRoot ?? process.cwd();
  const outputRoot = options.outputDir
    ? isAbsolute(options.outputDir)
      ? options.outputDir
      : resolve(projectRoot, options.outputDir)
    : resolve(projectRoot, DEFAULT_TRACE_OUTPUT_DIR);
  const dir = join(outputRoot, getTraceArtifactName(task));

  return {
    options,
    dir,
    tracePath: join(dir, 'trace.zip'),
    summaryPath: join(dir, 'trace-summary.json'),
    debugPath: join(dir, 'debug.md'),
  };
};

export const shouldCaptureTrace = (
  mode: PlaywrightTraceMode,
  retryCount: number,
): boolean =>
  mode === 'on' ||
  mode === 'retain-on-failure' ||
  (mode === 'on-first-retry' && retryCount === 1) ||
  (mode === 'on-all-retries' && retryCount > 0);

type TraceArtifacts = NonNullable<ReturnType<typeof getTraceArtifacts>>;

const getTraceArtifactName = (task: TestContext['task']) => {
  const source = [task.filepath, task.id, task.name].filter(Boolean).join(' ');
  let hash = 0;

  for (let i = 0; i < source.length; i++) {
    hash = (hash * 31 + source.charCodeAt(i)) >>> 0;
  }

  const sanitizedName = task.name
    .replaceAll(/[^A-Za-z0-9._-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 80);

  return `${sanitizedName || 'test'}-${hash.toString(16).padStart(8, '0')}`;
};

const getFormattedErrors = (task: TestContext['task']) => {
  return (task.result?.errors ?? []).map((error) => ({
    name: error.name,
    message: error.message,
    stack: error.stack,
  }));
};

const formatRelativePath = (projectRoot: string, path: string) => {
  const relativePath = relative(projectRoot, path);

  if (
    relativePath.startsWith('..') ||
    relativePath.startsWith(sep) ||
    isAbsolute(relativePath)
  ) {
    return path;
  }

  return relativePath || '.';
};

const quoteShellArg = (value: string) => {
  if (process.platform === 'win32') {
    return `"${value}"`;
  }

  return `'${value.replaceAll("'", `'\\''`)}'`;
};

const getShowTraceCommand = (
  artifacts: TraceArtifacts,
  projectRoot: string,
) => {
  const tracePath = quoteShellArg(
    formatRelativePath(projectRoot, artifacts.tracePath),
  );

  return `npx playwright show-trace ${tracePath}`;
};

const reserveTraceArtifacts = async (
  artifacts: TraceArtifacts,
): Promise<TraceArtifacts> => {
  await mkdir(dirname(artifacts.dir), { recursive: true });

  for (let index = 0; ; index++) {
    const dir = index === 0 ? artifacts.dir : `${artifacts.dir}-${index}`;

    try {
      await mkdir(dir);

      return {
        ...artifacts,
        dir,
        tracePath: join(dir, 'trace.zip'),
        summaryPath: join(dir, 'trace-summary.json'),
        debugPath: join(dir, 'debug.md'),
      };
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'EEXIST'
      ) {
        throw error;
      }
    }
  }
};

const writeTraceSummary = async ({
  artifacts,
  task,
}: {
  artifacts: TraceArtifacts;
  task: TestContext['task'];
}) => {
  const projectRoot = task.projectRoot ?? process.cwd();
  const showTraceCommand = getShowTraceCommand(artifacts, projectRoot);
  const errors = getFormattedErrors(task);
  const summary = {
    test: {
      id: task.id,
      name: task.name,
      file: task.filepath,
      status: task.result?.status,
    },
    error: errors[0],
    errors,
    artifacts: {
      trace: artifacts.tracePath,
      summary: artifacts.summaryPath,
      debug: artifacts.debugPath,
    },
    command: {
      showTrace: showTraceCommand,
    },
    note: 'trace.zip is the official Playwright trace artifact. Use the command above to inspect actions, DOM snapshots, screenshots, console, and network details.',
  };

  await writeFile(
    artifacts.summaryPath,
    `${JSON.stringify(summary, undefined, 2)}\n`,
  );

  await writeFile(
    artifacts.debugPath,
    [
      '# Playwright Trace Debug Report',
      '',
      '## Test',
      '',
      `- Name: ${task.name}`,
      `- File: ${task.filepath ?? 'unknown'}`,
      `- Status: ${task.result?.status ?? 'unknown'}`,
      '',
      '## Open Trace',
      '',
      '```bash',
      showTraceCommand,
      '```',
      '',
      '## Error',
      '',
      errors.length
        ? errors
            .map((error) =>
              [`### ${error.name ?? 'Error'}`, '', error.message ?? ''].join(
                '\n',
              ),
            )
            .join('\n\n')
        : 'No Rstest error was recorded for this test.',
      '',
      '## AI Debugging Notes',
      '',
      "- `trace.zip` is Playwright's official trace artifact, not a generic Chrome/Perfetto trace.",
      '- Inspect it with Playwright Trace Viewer for actions, DOM snapshots, screenshots, console, and network details.',
      '- Use `trace-summary.json` for Rstest-aware test metadata and error stacks.',
      '',
    ].join('\n'),
  );
};

export const attachTraceArtifacts = (
  task: TestContext['task'],
  artifacts: {
    tracePath: string;
    summaryPath: string;
    debugPath: string;
    options: { summary: boolean };
  },
): void => {
  if (!task.result) {
    return;
  }

  const attachments = (task.result.attachments ??= []);
  attachments.push({
    name: 'trace',
    path: artifacts.tracePath,
    contentType: 'application/zip',
  });

  if (artifacts.options.summary) {
    attachments.push(
      {
        name: 'trace-summary',
        path: artifacts.summaryPath,
        contentType: 'application/json',
      },
      {
        name: 'trace-debug',
        path: artifacts.debugPath,
        contentType: 'text/markdown',
      },
    );
  }
};

const printTraceSavedMessage = (
  artifacts: TraceArtifacts,
  task: TestContext['task'],
) => {
  const projectRoot = task.projectRoot ?? process.cwd();
  const tracePath = formatRelativePath(projectRoot, artifacts.tracePath);

  console.log(`[rstest-playwright] Trace saved: ${tracePath}`);
  if (artifacts.options.print) {
    console.log(
      `[rstest-playwright] View trace: ${getShowTraceCommand(artifacts, projectRoot)}`,
    );
  }
};

export const resolveLaunchOptions = ({
  debug,
  launchOptions,
}: PlaywrightOptions): LaunchOptions => {
  const debugOptions = getDebugOptions(debug);

  return {
    ...launchOptions,
    ...(debugOptions
      ? {
          headless: false,
          slowMo: debugOptions.slowMo ?? 100,
          devtools: debugOptions.devtools ?? true,
        }
      : {}),
  };
};

const getBrowserCacheKey = (options: PlaywrightOptions) =>
  JSON.stringify({
    browserName: options.browserName ?? DEFAULT_BROWSER_NAME,
    launchOptions: resolveLaunchOptions(options),
  });

const getBrowser = async (options: PlaywrightOptions) => {
  registerBrowserWorkerCleanup();
  const browserName = options.browserName ?? DEFAULT_BROWSER_NAME;
  const key = getBrowserCacheKey(options);
  const cachedBrowser = browserCache.get(key);

  if (cachedBrowser) {
    const browser = await cachedBrowser;
    if (browser.isConnected()) {
      return browser;
    }

    if (browserCache.get(key) === cachedBrowser) {
      browserCache.delete(key);
    }
  }

  const activeBrowser = browserCache.get(key);
  if (activeBrowser) {
    return activeBrowser;
  }

  const browser = browserTypes[browserName].launch(
    resolveLaunchOptions(options),
  );
  browserCache.set(key, browser);

  browser.then(
    (resolvedBrowser) => {
      resolvedBrowser.once('disconnected', () => {
        if (browserCache.get(key) === browser) {
          browserCache.delete(key);
        }
      });
    },
    () => {
      if (browserCache.get(key) === browser) {
        browserCache.delete(key);
      }
    },
  );

  return browser;
};

const closeBrowser = async (
  timeout = rstest.getConfig().hookTimeout,
): Promise<void> => {
  const browsers = [...browserCache.values()];
  browserCache.clear();
  browserCleanupRequested = false;

  await Promise.all(
    browsers.map((browser) =>
      withCleanupTimeout(
        'browser.close',
        async () => (await browser).close(),
        timeout,
      ),
    ),
  );
};

const registerBrowserWorkerCleanup = () => {
  if (browserWorkerCleanupRegistered) {
    return;
  }

  browserWorkerCleanupRegistered = true;
  const timeout = rstest.getConfig().hookTimeout;
  const cleanup = async () => {
    browserWorkerCleanupRegistered = false;
    await closeBrowser(timeout);
  };
  registerWorkerCleanup(cleanup);
};

const closeBrowserWhenIdle = async () => {
  if (browserCache.size === 0) {
    browserCleanupRequested = false;
    return;
  }
  if (activeBrowserFixtureCount > 0) {
    return;
  }

  browserCleanupRequested = false;
  browserCleanupPromise ??= closeBrowser().finally(() => {
    browserCleanupPromise = undefined;
  });

  await browserCleanupPromise;
};

const retainBrowser = () => {
  activeBrowserFixtureCount++;
  let released = false;

  return async (scheduleCleanup: boolean) => {
    if (released) {
      return;
    }

    released = true;
    activeBrowserFixtureCount--;

    if (!scheduleCleanup) {
      browserCleanupRequested = true;
    }

    if (!scheduleCleanup || browserCleanupRequested) {
      await closeBrowserWhenIdle();
    }
  };
};

const createStaticServerClose = (server: Server) => {
  let closePromise: Promise<void> | undefined;

  return () => {
    closePromise ??= new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }

      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });

    return closePromise;
  };
};

const listenStaticServer = async (
  server: Server,
  host: string,
  port: number,
) => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();

  const urlHost = host.includes(':') ? `[${host}]` : host;

  if (!address || typeof address === 'string') {
    return `http://${urlHost}:${port}`;
  }

  return `http://${urlHost}:${address.port}`;
};

const resolveStaticFile = async (root: string, pathName: string) => {
  const decodedPath = (() => {
    try {
      return decodeURIComponent(pathName);
    } catch {
      return;
    }
  })();

  if (!decodedPath) {
    return;
  }

  const filePath = resolve(
    root,
    decodedPath === '/' ? 'index.html' : `.${decodedPath}`,
  );
  const relativePath = relative(root, filePath);

  if (
    relativePath.startsWith('..') ||
    relativePath.startsWith(sep) ||
    isAbsolute(relativePath)
  ) {
    return;
  }

  const fileStat = await stat(filePath).catch(() => undefined);

  if (!fileStat?.isFile()) {
    return;
  }

  return filePath;
};

const startStaticServer = async (
  entry: string,
  {
    headers,
    host = DEFAULT_STATIC_SERVER_HOST,
    port = 0,
  }: PlaywrightServeOptions = {},
  projectRoot = process.cwd(),
): Promise<PlaywrightServeResult> => {
  const entryPath = isAbsolute(entry) ? entry : resolve(projectRoot, entry);
  const entryStat = await stat(entryPath);
  const root = entryStat.isDirectory() ? entryPath : dirname(entryPath);
  const indexFile = entryStat.isDirectory()
    ? join(entryPath, 'index.html')
    : entryPath;

  const server = createServer(async (request, response) => {
    if (!request.url) {
      response.writeHead(404).end();
      return;
    }

    const url = new URL(request.url, `http://${request.headers.host ?? host}`);
    const filePath =
      url.pathname === '/'
        ? indexFile
        : await resolveStaticFile(root, url.pathname);

    if (!filePath) {
      response.writeHead(404).end();
      return;
    }

    const content = await readFile(filePath).catch(() => undefined);

    if (!content) {
      response.writeHead(404).end();
      return;
    }

    response.writeHead(200, {
      'content-type':
        CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream',
      ...headers,
    });
    response.end(request.method === 'HEAD' ? undefined : content);
  });

  const origin = await listenStaticServer(server, host, port);
  const entryUrl = entryStat.isDirectory()
    ? origin
    : `${origin}/${encodeURIComponent(basename(entryPath))}`;

  const close = createStaticServerClose(server);

  return {
    url: basename(indexFile) === 'index.html' ? origin : entryUrl,
    close,
  };
};

const cleanupServer = async ({
  keepAliveOnDebug,
  playwright,
  server,
}: {
  keepAliveOnDebug?: boolean;
  playwright: PlaywrightOptions;
  server: PlaywrightServeResult;
}) => {
  if (keepAliveOnDebug !== false && isDebugEnabled(playwright.debug)) {
    console.log(
      `[rstest-playwright] Keep server alive for debugging: ${server.url}`,
    );
    return;
  }

  await server.close();
};

const defaultPlaywrightFixture = async (
  _context: TestContext,
  use: (options: PlaywrightOptions) => Promise<void>,
) => {
  const configuredPlaywright = getPlaywrightConfig();
  const options = configuredPlaywright
    ? structuredClone(configuredPlaywright)
    : undefined;
  await use({
    ...options,
    browserName: options?.browserName ?? DEFAULT_BROWSER_NAME,
  });
};

const cleanupBrowserFixture = [
  async (
    { onTestFailed, task }: TestContext,
    use: (value: undefined) => Promise<void>,
  ) => {
    const onTestFinalized = getOnTestFinalized(task);

    // closeBrowser owns the deadline so its operation-specific error is reported.
    if (onTestFinalized) {
      let release: ReturnType<typeof retainBrowser> | undefined;
      if (
        !onTestFinalized(async () => {
          await release?.(task.result?.status !== 'failed');
        }, 0)
      ) {
        return;
      }
      release = retainBrowser();
      await use(undefined);
      return;
    }

    const release = retainBrowser();
    onTestFailed(async () => {
      await release(false);
    }, 0);

    try {
      await use(undefined);
    } finally {
      if (task.result?.status !== 'failed') {
        await release(true);
      }
    }
  },
  { auto: true },
] satisfies Fixtures<
  { cleanupBrowser: undefined },
  PlaywrightFixture
>['cleanupBrowser'];

const playwrightFixtures = {
  cleanupBrowser: cleanupBrowserFixture,
  playwright: defaultPlaywrightFixture,

  browser: async (
    { playwright }: TestContext & Pick<PlaywrightFixture, 'playwright'>,
    use: (browser: Browser) => Promise<void>,
  ) => {
    const browser = await getBrowser(playwright);
    await use(browser);
  },

  context: async (
    {
      browser,
      onTestFailed,
      onTestFinished,
      playwright,
      task,
    }: TestContext & Pick<PlaywrightFixture, 'browser' | 'playwright'>,
    use: (context: BrowserContext) => Promise<void>,
  ) => {
    const context = await browser.newContext(playwright.contextOptions);
    const artifacts = getTraceArtifacts(playwright, task);
    let activeArtifacts: TraceArtifacts | undefined;
    let traceStarted = false;
    let cleanupPromise: Promise<void> | undefined;
    let finishCleanupPromise: Promise<void> | undefined;
    let finalized = false;
    let traceReported = false;
    let releaseBrowser: ReturnType<typeof retainBrowser> | undefined;
    let stagedTraceDir: string | undefined;
    let stagedTracePath: string | undefined;

    const finalizeTrace = async () => {
      if (!activeArtifacts || finalized) {
        return;
      }

      if (activeArtifacts.options.summary) {
        await writeTraceSummary({ artifacts: activeArtifacts, task });
      }

      attachTraceArtifacts(task, activeArtifacts);

      if (!traceReported) {
        printTraceSavedMessage(activeArtifacts, task);
        traceReported = true;
      }

      finalized = true;
    };

    const finishContextCleanup = (scheduleBrowserCleanup: boolean) => {
      if (finishCleanupPromise) {
        return finishCleanupPromise;
      }

      const cleanup = (async () => {
        try {
          if (stagedTraceDir && stagedTracePath) {
            try {
              if (task.result?.status === 'failed' && artifacts) {
                activeArtifacts = await reserveTraceArtifacts(artifacts);
                try {
                  await copyFile(stagedTracePath, activeArtifacts.tracePath);
                } catch (error) {
                  await rm(activeArtifacts.dir, {
                    recursive: true,
                    force: true,
                  });
                  activeArtifacts = undefined;
                  throw error;
                }
              }
            } finally {
              await rm(stagedTraceDir, { recursive: true, force: true });
              stagedTraceDir = undefined;
              stagedTracePath = undefined;
            }
          }

          await finalizeTrace();
        } finally {
          await releaseBrowser?.(scheduleBrowserCleanup);
        }
      })();

      finishCleanupPromise = cleanup;
      void cleanup.catch(() => {
        if (finishCleanupPromise === cleanup) {
          finishCleanupPromise = undefined;
        }
      });

      return cleanup;
    };

    const cleanupContext = () => {
      if (cleanupPromise) {
        // The first cleanup error has already been recorded by the runner
        // before onTestFailed invokes this compensation path.
        return cleanupPromise.catch(async () => {
          if (task.result?.status === 'failed' && !finalized) {
            await finishContextCleanup(false);
          }
        });
      }

      cleanupPromise = (async () => {
        const errors: unknown[] = [];
        try {
          if (artifacts && traceStarted) {
            const shouldSaveTrace =
              artifacts.options.mode === 'on' ||
              artifacts.options.mode === 'on-first-retry' ||
              artifacts.options.mode === 'on-all-retries' ||
              task.result?.status === 'failed';
            const shouldStageTrace =
              artifacts.options.mode === 'retain-on-failure' &&
              task.result?.status !== 'failed';

            if (shouldSaveTrace) {
              activeArtifacts = await reserveTraceArtifacts(artifacts);
              const tracePath = activeArtifacts.tracePath;
              try {
                await withCleanupTimeout('tracing.stop', () =>
                  context.tracing.stop({ path: tracePath }),
                );
              } catch (error) {
                await rm(activeArtifacts.dir, {
                  recursive: true,
                  force: true,
                });
                activeArtifacts = undefined;
                throw error;
              }
            } else if (shouldStageTrace) {
              stagedTraceDir = await mkdtemp(
                join(tmpdir(), 'rstest-playwright-trace-'),
              );
              stagedTracePath = join(stagedTraceDir, 'trace.zip');
              try {
                await withCleanupTimeout('tracing.stop', () =>
                  context.tracing.stop({ path: stagedTracePath }),
                );
              } catch (error) {
                await rm(stagedTraceDir, {
                  recursive: true,
                  force: true,
                });
                stagedTraceDir = undefined;
                stagedTracePath = undefined;
                throw error;
              }
            } else {
              await withCleanupTimeout('tracing.stop', () =>
                context.tracing.stop(),
              );
            }
          }
        } catch (error) {
          errors.push(error);
        }

        try {
          await withCleanupTimeout('context.close', () => context.close());
        } catch (error) {
          errors.push(error);
        }

        // Successful bodies defer trace retention until the runner records any
        // cleanup failure and invokes the onTestFailed compensation path.
        if (errors.length === 0 || task.result?.status === 'failed') {
          try {
            await finishContextCleanup(task.result?.status !== 'failed');
          } catch (error) {
            errors.push(error);
          }
        }

        if (errors.length === 1) {
          throw errors[0];
        }
        if (errors.length > 1) {
          // Rstest reports an error array with each original message and stack.
          throw errors;
        }
      })();

      return cleanupPromise;
    };

    const onTestFinalized = getOnTestFinalized(task);

    // Each Playwright operation has its own hookTimeout budget so a stalled
    // trace still reaches context.close and browser recovery before returning.
    if (onTestFinalized) {
      // Registered twice so LIFO runs `cleanupContext` first; if it throws,
      // the second call enters its `cleanupPromise` compensation path after
      // the runner records the cleanup error on `task.result`.
      const registered =
        onTestFinalized(cleanupContext, 0) &&
        onTestFinalized(cleanupContext, 0);
      if (!registered) {
        await cleanupContext();
        return;
      }
      releaseBrowser = retainBrowser();
    } else {
      onTestFailed(cleanupContext, 0);
    }

    if (artifacts) {
      try {
        await context.tracing.start({
          screenshots: artifacts.options.screenshots,
          snapshots: artifacts.options.snapshots,
          sources: artifacts.options.sources,
          title: task.name,
        });
        traceStarted = true;
      } catch (error) {
        await cleanupContext();
        throw error;
      }
    }

    if (onTestFinalized) {
      await use(context);
      return;
    }

    try {
      await use(context);
    } finally {
      if (task.result?.status !== 'failed') {
        releaseBrowser = retainBrowser();
        onTestFinished(async () => {
          if (task.result?.status !== 'failed') {
            await cleanupContext();
          }
        }, 0);
      }
    }
  },

  page: async (
    {
      context,
      onTestFailed,
      playwright,
      task,
    }: TestContext & Pick<PlaywrightFixture, 'context' | 'playwright'>,
    use: (page: Page) => Promise<void>,
  ) => {
    const page = await context.newPage();
    let closed = false;

    const closePage = async () => {
      if (closed) {
        return;
      }

      closed = true;
      await page.close();
    };

    const cleanupPage = async () => {
      if (closed) {
        return;
      }

      if (
        task.result?.status === 'failed' &&
        shouldPauseOnFailure(playwright)
      ) {
        console.log('[rstest-playwright] Paused on failed test for debugging.');
        await page.pause();
      }

      await closePage();
    };

    const onTestFinalized = getOnTestFinalized(task);
    const cleanupTimeout = shouldPauseOnFailure(playwright)
      ? DEBUG_PAUSE_TIMEOUT
      : undefined;

    if (onTestFinalized) {
      if (!onTestFinalized(cleanupPage, cleanupTimeout)) {
        await closePage();
        return;
      }
      await use(page);
      return;
    }

    onTestFailed(cleanupPage, cleanupTimeout);

    try {
      await use(page);
    } finally {
      if (task.result?.status !== 'failed') {
        await closePage();
      }
    }
  },

  request: async (
    {
      onTestFailed,
      playwright,
      task,
    }: TestContext & Pick<PlaywrightFixture, 'playwright'>,
    use: (request: APIRequestContext) => Promise<void>,
  ) => {
    const request = await playwrightRequest.newContext(
      playwright.requestOptions,
    );
    let released = false;

    const cleanupRequest = async () => {
      if (released) {
        return;
      }

      released = true;
      await request.dispose();
    };

    const onTestFinalized = getOnTestFinalized(task);
    if (onTestFinalized) {
      if (!onTestFinalized(cleanupRequest)) {
        await cleanupRequest();
        return;
      }
    } else {
      onTestFailed(cleanupRequest);
    }

    try {
      await use(request);
    } finally {
      if (task.result?.status !== 'failed') {
        await cleanupRequest();
      }
    }
  },

  serve: async (
    {
      onTestFailed,
      playwright,
      task,
    }: TestContext & Pick<PlaywrightFixture, 'playwright'>,
    use: (serve: PlaywrightServe) => Promise<void>,
  ) => {
    const servers: {
      keepAliveOnDebug?: boolean;
      released: boolean;
      server: PlaywrightServeResult;
    }[] = [];

    const cleanupServers = async () => {
      const errors: unknown[] = [];

      for (const entry of servers.toReversed()) {
        if (entry.released) {
          continue;
        }

        entry.released = true;
        try {
          await cleanupServer({
            ...entry,
            playwright,
          });
        } catch (error) {
          errors.push(error);
        }
      }

      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Failed to close Playwright servers.');
      }
    };

    const onTestFinalized = getOnTestFinalized(task);
    if (onTestFinalized) {
      if (!onTestFinalized(cleanupServers)) {
        return;
      }
    } else {
      onTestFailed(cleanupServers);
    }

    const serve: PlaywrightServe = async (entry, options) => {
      const server = await startStaticServer(entry, options, task.projectRoot);

      servers.push({
        keepAliveOnDebug: options?.keepAliveOnDebug,
        released: false,
        server,
      });

      return server;
    };

    try {
      await use(serve);
    } finally {
      if (task.result?.status !== 'failed') {
        await cleanupServers();
      }
    }
  },
};

type RstestTest<ExtraContext = object> = TestAPIs<ExtraContext>;
type TestName = Parameters<RstestTest>[0];

type TestCallback<ExtraContext> = (
  context: TestContext & ExtraContext,
) => void | Promise<void>;

type BeforeEachCallback<ExtraContext> = (
  context: TestContext & ExtraContext,
) =>
  | void
  | TestCallback<ExtraContext>
  | Promise<void | TestCallback<ExtraContext>>;

type TestForCallback<ExtraContext> = (
  param: unknown,
  context: TestContext & ExtraContext,
) => void | Promise<void>;

type RstestTestAPI<ExtraContext> =
  RstestTest<ExtraContext> | TestAPIs<ExtraContext>;

type TestPropertyPolicy = 'chain' | 'condition' | 'each' | 'extend' | 'for';

type RstestChainTest = Omit<TestAPIs, 'extend'>;

type PlaywrightChainKey = {
  [K in keyof TestAPIs]: TestAPIs[K] extends RstestChainTest ? K : never;
}[keyof TestAPIs];

type PlaywrightConditionKey = {
  [K in keyof TestAPIs]: TestAPIs[K] extends (
    condition: boolean,
  ) => RstestChainTest
    ? K
    : never;
}[keyof TestAPIs];

type PlaywrightPropertyPolicyByKey = {
  [K in PlaywrightChainKey]: 'chain';
} & {
  [K in PlaywrightConditionKey]: 'condition';
} & {
  each: 'each';
  extend: 'extend';
  for: 'for';
};

const TEST_PROPERTY_POLICIES: Partial<Record<string, TestPropertyPolicy>> = {
  concurrent: 'chain',
  each: 'each',
  extend: 'extend',
  fails: 'chain',
  for: 'for',
  only: 'chain',
  runIf: 'condition',
  sequential: 'chain',
  skip: 'chain',
  skipIf: 'condition',
  todo: 'chain',
} satisfies Record<keyof TestAPIs, TestPropertyPolicy> &
  PlaywrightPropertyPolicyByKey;

type CallableTest = (
  description: TestName,
  arg2?: unknown,
  arg3?: unknown,
) => void;
type RstestGlobal = typeof globalThis & {
  RSTEST_API?: {
    test?: {
      extend?: unknown;
    };
  };
};

type MaybeLocalExpectContext = TestContext & {
  _useLocalExpect?: boolean;
};

const getExpectForContext = (context: TestContext) => {
  const maybeLocalExpectContext = context as MaybeLocalExpectContext;
  const globalState = rstestExpect.getState();

  if (maybeLocalExpectContext._useLocalExpect) {
    return context.expect;
  }

  if (
    globalState.assertionCalls > 0 ||
    globalState.expectedAssertionsNumber !== null ||
    globalState.isExpectingAssertions
  ) {
    return rstestExpect;
  }

  return context.expect;
};

const hasExpectContext = (context: unknown): context is TestContext =>
  (typeof context === 'object' || typeof context === 'function') &&
  context !== null &&
  'expect' in context;

const preserveFixtureSource = <Fn extends (...args: never[]) => unknown>(
  original: Fn,
  wrapped: Fn,
): Fn => {
  Object.defineProperty(wrapped, 'toString', {
    configurable: true,
    value: () => original.toString(),
  });
  return wrapped;
};

const splitByTopLevelComma = (source: string) => {
  const result: string[] = [];
  const stack: string[] = [];
  let start = 0;

  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === '{' || char === '[' || char === '(') {
      stack.push(char === '{' ? '}' : char === '[' ? ']' : ')');
    } else if (char === stack[stack.length - 1]) {
      stack.pop();
    } else if (!stack.length && char === ',') {
      const token = source.substring(start, i).trim();
      if (token) {
        result.push(token);
      }
      start = i + 1;
    }
  }

  const token = source.substring(start).trim();
  if (token) {
    result.push(token);
  }

  return result;
};

const getFunctionParameterSource = (fn: (...args: never[]) => unknown) => {
  const match = /(?:async)?(?:\s+function)?[^(]*\(([^)]*)/.exec(fn.toString());

  return match ? splitByTopLevelComma(match[1]!.trim()) : [];
};

// Playwright's test.for documents allowing a named second parameter for built-in
// TestContext access without triggering fixture setup or destructuring errors.
const preserveForFixtureSource = <Fn extends (...args: never[]) => unknown>(
  original: Fn,
  wrapped: Fn,
): Fn => {
  const [, contextParam] = getFunctionParameterSource(original);
  const fixtureParam = contextParam?.startsWith('{') ? contextParam : '_';

  Object.defineProperty(wrapped, 'toString', {
    configurable: true,
    value: () => `(_, ${fixtureParam}) => {}`,
  });

  return wrapped;
};

const isFixtureOptions = (value: unknown) => {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.prototype.hasOwnProperty.call(value, 'auto')
  );
};

const isFixtureTuple = (fixture: readonly unknown[]) => {
  return (
    (fixture.length === 1 && typeof fixture[0] === 'function') ||
    isFixtureOptions(fixture[1])
  );
};

const wrapTestContextCallback = <Fn extends (...args: any[]) => unknown>(
  fn: Fn,
): Fn => {
  return preserveFixtureSource(fn, (async (...args: Parameters<Fn>) => {
    const [context] = args as unknown as [TestContext | object, ...unknown[]];
    const result = hasExpectContext(context)
      ? await withPlaywrightExpect(
          () => getExpectForContext(context),
          () => fn(...args),
        )
      : await fn(...args);

    return typeof result === 'function'
      ? wrapTestContextCallback(result as (...args: any[]) => unknown)
      : result;
  }) as Fn);
};

const wrapFixtureEntry = <T>(fixture: T): T => {
  if (Array.isArray(fixture)) {
    if (!isFixtureTuple(fixture)) {
      return fixture;
    }

    const [value, ...options] = fixture;

    return [
      typeof value === 'function'
        ? wrapTestContextCallback(value as (...args: any[]) => unknown)
        : value,
      ...options,
    ] as T;
  }

  return typeof fixture === 'function'
    ? (wrapTestContextCallback(
        fixture as (...args: any[]) => unknown,
      ) as unknown as T)
    : fixture;
};

const wrapFixtures = <T extends Record<string, any>, ExtraContext>(
  fixtures: PlaywrightFixtures<T, ExtraContext>,
): PlaywrightFixtures<T, ExtraContext> => {
  return Object.fromEntries(
    Object.entries(fixtures).map(([key, value]) => [
      key,
      wrapFixtureEntry(value),
    ]),
  ) as PlaywrightFixtures<T, ExtraContext>;
};

const wrapNamedFixture = <Value>(fixture: Value): Value => {
  if (typeof fixture !== 'function') {
    return fixture;
  }

  const callback = fixture as (...args: unknown[]) => unknown;
  return preserveFixtureSource(callback, (async (...args: unknown[]) => {
    const [context, lifecycle, ...rest] = args as [
      TestContext | object,
      FixtureLifecycle,
      ...unknown[],
    ];
    if (!hasExpectContext(context)) {
      return callback(...args);
    }

    const getExpect = () => getExpectForContext(context);
    const wrappedLifecycle: FixtureLifecycle = {
      onCleanup(cleanup) {
        lifecycle.onCleanup(() => withPlaywrightExpect(getExpect, cleanup));
      },
    };

    return withPlaywrightExpect(getExpect, () =>
      callback(context, wrappedLifecycle, ...rest),
    );
  }) as typeof callback) as Value;
};

export type PlaywrightFixtures<
  FixturesContext extends Record<string, any>,
  ExtraContext,
> = Fixtures<FixturesContext, ExtraContext>;

export type PlaywrightTestBase<ExtraContext = PlaywrightFixture> = Omit<
  RstestTest<ExtraContext>,
  | 'each'
  | 'extend'
  | 'fail'
  | 'for'
  | PlaywrightChainKey
  | PlaywrightConditionKey
> & {
  (
    description: TestName,
    fn?: (context: TestContext & ExtraContext) => void | Promise<void>,
    timeout?: number,
  ): void;
  (
    description: TestName,
    options: TestOptions,
    fn?: (context: TestContext & ExtraContext) => void | Promise<void>,
  ): void;
  each: RstestTest<ExtraContext>['each'];
  fail: PlaywrightTestBase<ExtraContext>;
  for: TestForFn<ExtraContext>;
} & {
  [K in PlaywrightChainKey]: PlaywrightTestBase<ExtraContext>;
} & {
  [K in PlaywrightConditionKey]: (
    condition: boolean,
  ) => PlaywrightTestBase<ExtraContext>;
};

type RstestAfterAll = typeof rstestAfterAll;
type RstestAfterEach = typeof rstestAfterEach;
type RstestBeforeAll = typeof rstestBeforeAll;
type RstestBeforeEach = typeof rstestBeforeEach;
type RstestDescribe = typeof rstestDescribe;

const wrapHook =
  <Fn extends (...args: never[]) => unknown>(
    hook: (fn: Fn, timeout?: number) => void,
  ): ((fn: Fn, timeout?: number) => void) =>
  (fn, timeout) =>
    hook(wrapTestContextCallback(fn), timeout);

type MergeContext<ExtraContext, FixturesContext> = {
  [
    K in keyof FixturesContext | keyof ExtraContext
  ]: K extends keyof FixturesContext
    ? FixturesContext[K]
    : K extends keyof ExtraContext
      ? ExtraContext[K]
      : never;
};

type MergeNamedContext<
  Context,
  Name extends string,
  Value,
> = Name extends string ? MergeContext<Context, Record<Name, Value>> : never;

type AsciiLowercaseLetter =
  | 'a'
  | 'b'
  | 'c'
  | 'd'
  | 'e'
  | 'f'
  | 'g'
  | 'h'
  | 'i'
  | 'j'
  | 'k'
  | 'l'
  | 'm'
  | 'n'
  | 'o'
  | 'p'
  | 'q'
  | 'r'
  | 's'
  | 't'
  | 'u'
  | 'v'
  | 'w'
  | 'x'
  | 'y'
  | 'z';

type IdentifierStart =
  AsciiLowercaseLetter | Uppercase<AsciiLowercaseLetter> | '$' | '_';
type IdentifierPart =
  IdentifierStart | '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9';

type IsIdentifierRest<Name extends string> = string extends Name
  ? false
  : Name extends ''
    ? true
    : Name extends `${infer First}${infer Rest}`
      ? First extends IdentifierPart
        ? IsIdentifierRest<Rest>
        : false
      : false;

type IsIdentifier<Name extends string> = string extends Name
  ? false
  : Name extends `${infer First}${infer Rest}`
    ? First extends IdentifierStart
      ? IsIdentifierRest<Rest>
      : false
    : false;

type ReservedNamedFixtureName = keyof TestContext | '_useLocalExpect';

type NamedFixtureName<Name extends string> =
  Name extends ReservedNamedFixtureName
    ? never
    : IsIdentifier<Name> extends true
      ? Name
      : never;

// This must match runtime `typeof value === 'function'`, including broadly
// typed Function and CallableFunction values without call signatures.
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
type RuntimeFunction = Function;

type PlaywrightNamedFixture<Value, Context> =
  | (Value extends RuntimeFunction ? never : Value)
  | ((context: Context, lifecycle: FixtureLifecycle) => Value | Promise<Value>);

type PlaywrightTestFixtureName<
  Name extends string,
  FileFixtures,
  WorkerFixtures,
> = Name extends keyof FileFixtures | keyof WorkerFixtures
  ? never
  : NamedFixtureName<Name>;

type PlaywrightScopedFixtureName<
  Name extends string,
  TestFixtures,
  FileFixtures,
  WorkerFixtures,
> = Name extends keyof TestFixtures | keyof FileFixtures | keyof WorkerFixtures
  ? never
  : NamedFixtureName<Name>;

type PlaywrightExtend<TestFixtures, FileFixtures, WorkerFixtures> = {
  <T extends Record<string, any> = object>(
    fixtures: PlaywrightFixtures<
      T,
      TestFixtures & FileFixtures & WorkerFixtures
    > &
      Partial<Record<keyof FileFixtures | keyof WorkerFixtures, never>>,
  ): PlaywrightTest<
    MergeContext<TestFixtures, T>,
    FileFixtures,
    WorkerFixtures
  >;
  <Name extends string, Value>(
    name: PlaywrightTestFixtureName<Name, FileFixtures, WorkerFixtures>,
    fixture: PlaywrightNamedFixture<
      Value,
      Omit<TestContext & TestFixtures & FileFixtures & WorkerFixtures, Name>
    >,
  ): PlaywrightTest<
    MergeNamedContext<TestFixtures, Name, Value>,
    FileFixtures,
    WorkerFixtures
  >;
  <Name extends string, Value>(
    name: PlaywrightScopedFixtureName<
      Name,
      TestFixtures,
      FileFixtures,
      WorkerFixtures
    >,
    options: WorkerFixtureOptions,
    fixture: PlaywrightNamedFixture<Value, Omit<WorkerFixtures, Name>>,
  ): PlaywrightTest<
    TestFixtures,
    FileFixtures,
    MergeNamedContext<WorkerFixtures, Name, Value>
  >;
  <Name extends string, Value>(
    name: PlaywrightScopedFixtureName<
      Name,
      TestFixtures,
      FileFixtures,
      WorkerFixtures
    >,
    options: FileFixtureOptions,
    fixture: PlaywrightNamedFixture<
      Value,
      Omit<FileFixtures & WorkerFixtures, Name>
    >,
  ): PlaywrightTest<
    TestFixtures,
    MergeNamedContext<FileFixtures, Name, Value>,
    WorkerFixtures
  >;
};

export type PlaywrightTest<
  TestFixtures = PlaywrightFixture,
  FileFixtures = object,
  WorkerFixtures = object,
> = PlaywrightTestBase<TestFixtures & FileFixtures & WorkerFixtures> & {
  extend: PlaywrightExtend<TestFixtures, FileFixtures, WorkerFixtures>;
  afterAll: RstestAfterAll;
  afterEach: <HookContext = TestFixtures & FileFixtures & WorkerFixtures>(
    fn: TestCallback<HookContext>,
    timeout?: number,
  ) => void;
  beforeAll: RstestBeforeAll;
  beforeEach: <HookContext = TestFixtures & FileFixtures & WorkerFixtures>(
    fn: BeforeEachCallback<HookContext>,
    timeout?: number,
  ) => void;
  describe: typeof rstestDescribe;
};

const createPlaywrightTest = <ExtraContext>(
  rstestTest: RstestTestAPI<ExtraContext>,
): PlaywrightTest<ExtraContext> => {
  const wrapTestCallback = (
    fn: TestCallback<ExtraContext>,
  ): TestCallback<ExtraContext> => {
    return preserveFixtureSource(fn, ((context) =>
      withPlaywrightExpect(
        () => getExpectForContext(context),
        () => fn(context),
      )) as typeof fn);
  };
  const wrapEachCallback = <Fn extends (...args: any[]) => unknown>(
    fn: Fn,
  ): Fn => {
    const wrapped = ((...args) => {
      const context = args[args.length - 1] as TestContext | undefined;

      return hasExpectContext(context)
        ? withPlaywrightExpect(
            () => getExpectForContext(context),
            () => fn(...args.slice(0, -1)),
          )
        : fn(...args);
    }) as Fn;

    Object.defineProperty(wrapped, TEST_EACH_CONTEXT_SYMBOL, {
      value: true,
    });

    return wrapped;
  };
  const wrapEachTestCall = (
    testCall: ReturnType<RstestTest<ExtraContext>['each']>,
  ): ReturnType<RstestTest<ExtraContext>['each']> => {
    return ((description, arg2, arg3) => {
      if (typeof arg2 === 'function') {
        return (testCall as CallableTest)(
          description,
          wrapEachCallback(arg2),
          arg3 as number | undefined,
        );
      }

      return (testCall as CallableTest)(
        description,
        arg2,
        typeof arg3 === 'function' ? wrapEachCallback(arg3) : undefined,
      );
    }) as ReturnType<RstestTest<ExtraContext>['each']>;
  };
  const wrapForCallback = (
    fn: TestForCallback<ExtraContext>,
  ): TestForCallback<ExtraContext> => {
    return preserveForFixtureSource(fn, ((param, context) =>
      withPlaywrightExpect(
        () => getExpectForContext(context),
        () => fn(param, context),
      )) as typeof fn);
  };
  const wrapForTestCall = (
    testCall: ReturnType<TestForFn<ExtraContext>>,
  ): ReturnType<TestForFn<ExtraContext>> => {
    return ((description, arg2, arg3) => {
      if (typeof arg2 === 'function') {
        return (testCall as CallableTest)(
          description,
          wrapForCallback(arg2 as TestForCallback<ExtraContext>),
          arg3 as number | undefined,
        );
      }

      return (testCall as CallableTest)(
        description,
        arg2,
        typeof arg3 === 'function'
          ? wrapForCallback(arg3 as TestForCallback<ExtraContext>)
          : undefined,
      );
    }) as ReturnType<TestForFn<ExtraContext>>;
  };
  return new Proxy(rstestTest, {
    apply(target, _thisArg, args) {
      const [description, arg2, arg3] = args;

      if (typeof arg2 === 'function') {
        return target(
          description as TestName,
          wrapTestCallback(arg2 as TestCallback<ExtraContext>),
          arg3 as number | undefined,
        );
      }

      return target(
        description as TestName,
        arg2 as TestOptions,
        typeof arg3 === 'function'
          ? wrapTestCallback(arg3 as TestCallback<ExtraContext>)
          : undefined,
      );
    },
    get(target, key, receiver) {
      if (key === 'afterAll') {
        return wrapHook(rstestAfterAll);
      }
      if (key === 'afterEach') {
        return wrapHook(rstestAfterEach);
      }
      if (key === 'beforeAll') {
        return wrapHook(rstestBeforeAll);
      }
      if (key === 'beforeEach') {
        return wrapHook(rstestBeforeEach);
      }
      if (key === 'describe') {
        return rstestDescribe;
      }
      const propertyPolicy =
        typeof key === 'string' ? TEST_PROPERTY_POLICIES[key] : undefined;

      if (propertyPolicy === 'extend') {
        const extend =
          'extend' in target ? target.extend.bind(target) : undefined;

        return extend
          ? (...args: unknown[]) => {
              const wrappedArgs =
                typeof args[0] === 'string' &&
                (args.length === 2 || args.length === 3)
                  ? [
                      ...args.slice(0, -1),
                      wrapNamedFixture(args[args.length - 1]),
                    ]
                  : typeof args[0] !== 'string' && args.length === 1
                    ? [
                        wrapFixtures(
                          args[0] as PlaywrightFixtures<
                            Record<string, unknown>,
                            ExtraContext
                          >,
                        ),
                      ]
                    : args;
              // A Proxy loses the overload set at runtime; the public
              // PlaywrightExtend type validates calls before this forwarding seam.
              const extended = (
                extend as (...args: unknown[]) => TestAPIs<ExtraContext>
              )(...wrappedArgs);
              return createPlaywrightTest(extended);
            }
          : undefined;
      }
      if (key === 'fail') {
        const fails = target.fails;
        return typeof fails === 'function'
          ? createPlaywrightTest(
              fails as unknown as RstestTestAPI<ExtraContext>,
            )
          : fails;
      }
      if (propertyPolicy === 'chain') {
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function'
          ? createPlaywrightTest(value as RstestTestAPI<ExtraContext>)
          : value;
      }
      if (propertyPolicy === 'condition') {
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function'
          ? (condition: boolean) =>
              createPlaywrightTest(
                value(condition) as RstestTestAPI<ExtraContext>,
              )
          : value;
      }
      if (propertyPolicy === 'each') {
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function'
          ? (...args: Parameters<RstestTest<ExtraContext>['each']>) =>
              wrapEachTestCall(value(...args))
          : value;
      }
      if (propertyPolicy === 'for') {
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function'
          ? (...args: Parameters<TestForFn<ExtraContext>>) =>
              wrapForTestCall(value(...args))
          : value;
      }

      return Reflect.get(target, key, receiver);
    },
  }) as unknown as PlaywrightTest<ExtraContext>;
};

const getPlaywrightBase = () =>
  base.extend<PlaywrightFixture>(playwrightFixtures);

const hasPlaywrightBase = () =>
  typeof (globalThis as RstestGlobal).RSTEST_API?.test?.extend === 'function';

const lazyPlaywrightBase = new Proxy(base as RstestTestAPI<PlaywrightFixture>, {
  apply(_target, thisArg, args) {
    if (!hasPlaywrightBase()) {
      return Reflect.apply(base, thisArg, args);
    }

    return Reflect.apply(getPlaywrightBase(), thisArg, args);
  },
  get(_target, key, receiver) {
    if (!hasPlaywrightBase()) {
      return Reflect.get(base, key, receiver);
    }

    return Reflect.get(getPlaywrightBase(), key, receiver);
  },
  has(_target, key) {
    return hasPlaywrightBase() && key === 'extend';
  },
});

export const test: PlaywrightTest = createPlaywrightTest(lazyPlaywrightBase);

export const afterAll: RstestAfterAll = wrapHook(rstestAfterAll);
export const afterEach: RstestAfterEach = wrapHook(rstestAfterEach);
export const beforeAll: RstestBeforeAll = wrapHook(rstestBeforeAll);
export const beforeEach: RstestBeforeEach = wrapHook(rstestBeforeEach);
export const describe: RstestDescribe = rstestDescribe;
