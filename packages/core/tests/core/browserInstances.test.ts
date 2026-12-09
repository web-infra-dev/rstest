import { describe, expect, it } from '@rstest/core';
import {
  resolveBrowserInstances,
  selectCliInstanceProjects,
} from '../../src/core/browser/browserInstances';
import type { InternalProjectContext } from '../../src/types';

const makeProject = (
  browser: Record<string, unknown> = {},
): InternalProjectContext =>
  ({
    name: 'p',
    normalizedConfig: {
      browser: {
        enabled: true,
        provider: 'playwright',
        headless: true,
        screenshotFailures: true,
        strictPort: false,
        providerOptions: {},
        ...browser,
      },
    },
  }) as unknown as InternalProjectContext;

describe('resolveBrowserInstances', () => {
  it('resolves the default single chromium instance with project defaults merged', () => {
    expect(resolveBrowserInstances(makeProject())).toEqual([
      {
        name: 'p',
        browserName: 'chromium',
        headless: true,
        screenshotFailures: true,
        providerOptions: {},
      },
    ]);
  });

  it('expands an instance list into one plain instance per browser', () => {
    expect(
      resolveBrowserInstances(
        makeProject({
          headless: false,
          screenshotFailures: false,
          viewport: 'iPhone12Pro',
          instances: [{ browserName: 'chromium' }, { browserName: 'firefox' }],
        }),
      ),
    ).toEqual([
      {
        name: 'p (chromium)',
        browserName: 'chromium',
        headless: false,
        screenshotFailures: false,
        viewport: 'iPhone12Pro',
        providerOptions: {},
      },
      {
        name: 'p (firefox)',
        browserName: 'firefox',
        headless: false,
        screenshotFailures: false,
        viewport: 'iPhone12Pro',
        providerOptions: {},
      },
    ]);
  });

  it('deep-merges per-entry plain providerOptions and expect overrides over project defaults', () => {
    const entries = resolveBrowserInstances(
      makeProject({
        viewport: 'iPhone12Pro',
        expect: {
          toMatchScreenshot: {
            screenshotDirectory: 'baselines',
            comparatorOptions: { threshold: 0.1 },
          },
        },
        providerOptions: {
          launch: { channel: 'chromium', args: ['--no-sandbox'] },
          context: { locale: 'en-US', timezoneId: 'Pacific/Honolulu' },
        },
        instances: [
          { browserName: 'chromium' },
          {
            browserName: 'firefox',
            headless: false,
            viewport: 'GalaxyZFold5',
            expect: {
              toMatchScreenshot: {
                comparatorOptions: { maxDiffPixelRatio: 0.02 },
              },
            },
            providerOptions: { context: { locale: 'fr-FR' } },
          },
          {
            browserName: 'webkit',
            providerOptions: { launch: { channel: 'webkit-nightly' } },
          },
        ],
      }),
    );

    expect(entries).toMatchObject([
      { browserName: 'chromium', headless: true, viewport: 'iPhone12Pro' },
      {
        browserName: 'firefox',
        headless: false,
        viewport: 'GalaxyZFold5',
        expect: {
          toMatchScreenshot: {
            screenshotDirectory: 'baselines',
            comparatorOptions: { threshold: 0.1, maxDiffPixelRatio: 0.02 },
          },
        },
        providerOptions: {
          launch: { channel: 'chromium', args: ['--no-sandbox'] },
          context: { locale: 'fr-FR', timezoneId: 'Pacific/Honolulu' },
        },
      },
      {
        browserName: 'webkit',
        headless: true,
        viewport: 'iPhone12Pro',
        providerOptions: {
          launch: { channel: 'webkit-nightly', args: ['--no-sandbox'] },
          context: { locale: 'en-US', timezoneId: 'Pacific/Honolulu' },
        },
      },
    ]);
  });

  it('replaces arrays, functions, and class instances as leaves when merging entry overrides', () => {
    class Logger {
      log() {
        return 'logged';
      }
    }
    const logger = new Logger();
    const baseLog = () => {};
    const overrideLog = () => {};
    const resolveScreenshotPath = ({ testName }: { testName: string }) =>
      `${testName}.png`;

    const [firefox] = resolveBrowserInstances(
      makeProject({
        expect: {
          toMatchScreenshot: { resolveScreenshotPath },
        },
        providerOptions: {
          launch: {
            args: ['--no-sandbox'],
            logger,
            hooks: { onLog: baseLog },
          },
        },
        instances: [
          {
            browserName: 'firefox',
            expect: {
              toMatchScreenshot: { comparatorOptions: { threshold: 0.2 } },
            },
            providerOptions: {
              launch: {
                args: ['--headless'],
                hooks: { onLog: overrideLog },
              },
            },
          },
        ],
      }),
    );

    const launch = firefox!.providerOptions.launch as {
      args: string[];
      logger: unknown;
      hooks: { onLog: unknown };
    };
    expect(launch.args).toEqual(['--headless']);
    expect(launch.logger).toBe(logger);
    expect(launch.hooks.onLog).toBe(overrideLog);
    expect(firefox!.expect?.toMatchScreenshot?.resolveScreenshotPath).toBe(
      resolveScreenshotPath,
    );
  });

  it('inherits the screenshot cleanup policy unless the instance overrides it', () => {
    const entries = resolveBrowserInstances(
      makeProject({
        screenshotFailures: { clean: false },
        instances: [
          { browserName: 'chromium' },
          { browserName: 'webkit', screenshotFailures: { clean: true } },
          { browserName: 'firefox', screenshotFailures: false },
        ],
      }),
    );
    expect(entries.map((entry) => entry.screenshotFailures)).toEqual([
      { clean: false },
      { clean: true },
      false,
    ]);
  });

  it('rejects an empty instances list', () => {
    expect(() =>
      resolveBrowserInstances(makeProject({ instances: [] })),
    ).toThrow(/must not be empty/);
  });

  it('rejects duplicate browser names within one project', () => {
    expect(() =>
      resolveBrowserInstances(
        makeProject({
          instances: [{ browserName: 'chromium' }, { browserName: 'chromium' }],
        }),
      ),
    ).toThrow(/appears twice/);
  });

  it('rejects unknown browser names in config', () => {
    expect(() =>
      resolveBrowserInstances(
        makeProject({ instances: [{ browserName: 'macOS' }] }),
      ),
    ).toThrow(/must be an object with a `browserName` field/);
  });

  it('rejects a string item and shows the object form', () => {
    expect(() =>
      resolveBrowserInstances(makeProject({ instances: ['chromium'] })),
    ).toThrow(/Use `\{ browserName: "chromium" \}`/);
  });

  it('rejects a non-array instances value', () => {
    expect(() =>
      resolveBrowserInstances(makeProject({ instances: 'chromium' })),
    ).toThrow(/must be an array of objects/);
  });

  it('rejects non-plain providerOptions on an instance entry', () => {
    for (const invalid of ['bad', ['--flag'], null]) {
      expect(() =>
        resolveBrowserInstances(
          makeProject({
            instances: [{ browserName: 'chromium', providerOptions: invalid }],
          }),
        ),
      ).toThrow(
        /Browser instance 'chromium' `providerOptions` must be a plain object/,
      );
    }
  });

  describe('CLI selection', () => {
    const configured = [
      { browserName: 'chromium' },
      { browserName: 'firefox', headless: false },
    ];

    it('keeps the configured instance name and overrides when filtering a multi-browser project', () => {
      expect(
        resolveBrowserInstances(
          makeProject({ instances: configured, cliInstances: ['firefox'] }),
        ),
      ).toMatchObject([
        { name: 'p (firefox)', browserName: 'firefox', headless: false },
      ]);
    });

    it('keeps the plain project name when filtering a single-browser project', () => {
      expect(
        resolveBrowserInstances(
          makeProject({
            instances: [{ browserName: 'chromium' }],
            cliInstances: ['chromium'],
          }),
        ),
      ).toMatchObject([{ name: 'p', browserName: 'chromium' }]);
      expect(
        resolveBrowserInstances(makeProject({ cliInstances: ['chromium'] })),
      ).toMatchObject([{ name: 'p', browserName: 'chromium' }]);
    });

    it('never creates an instance from a name: unmatched names select nothing', () => {
      expect(
        resolveBrowserInstances(
          makeProject({
            instances: [{ browserName: 'chromium' }],
            cliInstances: ['firefox'],
          }),
        ),
      ).toEqual([]);
    });

    it('selects the default chromium instance when nothing is configured', () => {
      expect(
        resolveBrowserInstances(
          makeProject({ cliInstances: ['chromium'] }),
        ).map((instance) => instance.browserName),
      ).toEqual(['chromium']);
    });

    it('rejects unknown names', () => {
      expect(() =>
        resolveBrowserInstances(makeProject({ cliInstances: ['safari'] })),
      ).toThrow(/Unknown browser value "safari"/);
    });

    it('rejects a duplicated selection', () => {
      expect(() =>
        resolveBrowserInstances(
          makeProject({ cliInstances: ['chromium', 'chromium'] }),
        ),
      ).toThrow(/appears twice/);
    });
  });
});

describe('selectCliInstanceProjects', () => {
  const named = (name: string, browser: Record<string, unknown> = {}) => ({
    ...makeProject(browser),
    name,
  });
  const nodeProject = {
    name: 'node',
    normalizedConfig: { browser: { enabled: false } },
  } as unknown as InternalProjectContext;

  it('returns the projects untouched without a CLI selection', () => {
    const projects = [named('a'), nodeProject];
    expect(selectCliInstanceProjects(projects)).toBe(projects);
  });

  it('skips a browser project with no matching instance and keeps node projects', () => {
    const web = named('web', {
      instances: [{ browserName: 'chromium' }, { browserName: 'webkit' }],
      cliInstances: ['webkit'],
    });
    const other = named('other', {
      instances: [{ browserName: 'chromium' }],
      cliInstances: ['webkit'],
    });
    expect(selectCliInstanceProjects([web, other, nodeProject])).toEqual([
      web,
      nodeProject,
    ]);
  });

  it('errors on a name no browser project configures, naming the configured browsers', () => {
    const web = named('web', {
      instances: [{ browserName: 'chromium' }, { browserName: 'webkit' }],
      cliInstances: ['firefox'],
    });
    expect(() => selectCliInstanceProjects([web])).toThrow(
      /Browser "firefox" from `--browser\.instances` is not configured by any selected browser project\. Configured browsers per project: "web": chromium, webkit\./,
    );
  });
});
