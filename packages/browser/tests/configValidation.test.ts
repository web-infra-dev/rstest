import { describe, expect, it } from '@rstest/core';
import { browserIgnoredRuntimeConfigKeys } from '@rstest/core/internal/browser';
import type {
  InternalContext,
  InternalProjectContext,
} from '@rstest/core/internal/browser';
import {
  browserValidatedIgnoredKeys,
  validateBrowserConfig,
  validateBrowserCoverageConfig,
} from '../src/configValidation';

describe('browser config validation lockstep', () => {
  it('checks every browser-ignored RuntimeConfig key from the capability table', () => {
    // Anti-#1389: a new 'ignored-warn' / 'stripped' row in executorCapabilities
    // without a matching check in configValidation would be a silent browser
    // no-op. Importing configValidation also runs its module-load assertion.
    for (const key of browserIgnoredRuntimeConfigKeys) {
      expect(browserValidatedIgnoredKeys).toContain(key);
    }
  });
});

describe('browser config validation errors', () => {
  const makeProject = (
    name: string,
    browser: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): InternalProjectContext =>
    ({
      name,
      normalizedConfig: {
        isolate: true,
        setupFiles: [],
        testEnvironment: { name: 'node' },
        detectAsyncLeaks: false,
        logHeapUsage: false,
        browser: {
          enabled: false,
          provider: 'playwright',
          headless: true,
          screenshotFailures: false,
          strictPort: false,
          providerOptions: {},
          instances: [
            {
              browserName: 'chromium',
              headless: true,
              screenshotFailures: false,
              providerOptions: {},
            },
          ],
          ...browser,
        },
        ...extra,
      },
    }) as unknown as InternalProjectContext;

  const makeContext = (
    projects: InternalProjectContext[],
    coverage?: Record<string, unknown>,
  ): InternalContext =>
    ({
      command: 'run',
      projects,
      normalizedConfig: {
        coverage: coverage ?? { enabled: false },
        pool: { type: 'forks' },
      },
    }) as unknown as InternalContext;

  it('accepts a run selecting several headless browsers in one project', () => {
    const context = makeContext([
      makeProject('p', {
        enabled: true,
        instances: [
          {
            browserName: 'chromium',
            headless: true,
            screenshotFailures: false,
            providerOptions: {},
          },
          {
            browserName: 'firefox',
            headless: true,
            screenshotFailures: false,
            providerOptions: {},
          },
        ],
      }),
    ]);
    expect(() => validateBrowserConfig(context)).not.toThrow();
  });

  it('accepts watch and run mixing headed and headless browsers', () => {
    const commandContext = (
      command: string,
      projects: InternalProjectContext[],
    ): InternalContext =>
      ({
        command,
        projects,
        normalizedConfig: {
          coverage: { enabled: false },
          pool: { type: 'forks' },
        },
      }) as unknown as InternalContext;

    const hybrid = [
      makeProject('p', {
        enabled: true,
        instances: [
          {
            browserName: 'chromium',
            headless: false,
            screenshotFailures: false,
            providerOptions: {},
          },
          {
            browserName: 'firefox',
            headless: true,
            screenshotFailures: false,
            providerOptions: {},
          },
        ],
      }),
    ];
    expect(() =>
      validateBrowserConfig(commandContext('watch', hybrid)),
    ).not.toThrow();
    expect(() =>
      validateBrowserConfig(commandContext('run', hybrid)),
    ).not.toThrow();
  });

  it('validates the viewport of every resolved browser entry', () => {
    // Entries carry merged project defaults, so their viewport runs through
    // the same shape checks as the project-level value.
    const badWidth = makeProject('a', {
      enabled: true,
      instances: [
        {
          browserName: 'chromium',
          headless: true,
          screenshotFailures: false,
          providerOptions: {},
          viewport: { width: 0, height: 600 },
        },
      ],
    });
    expect(() => validateBrowserConfig(makeContext([badWidth]))).toThrow(
      /browser\.viewport\.width must be a positive number/,
    );

    const badPreset = makeProject('b', {
      enabled: true,
      instances: [
        {
          browserName: 'firefox',
          headless: true,
          screenshotFailures: false,
          providerOptions: {},
          viewport: 'NotAPreset',
        },
      ],
    });
    expect(() => validateBrowserConfig(makeContext([badPreset]))).toThrow(
      /browser\.viewport must be a valid preset id/,
    );

    for (const invalidPreset of [' iPhoneSE ', 'toString']) {
      const invalidPresetProject = makeProject('c', {
        enabled: true,
        instances: [
          {
            browserName: 'chromium',
            headless: true,
            screenshotFailures: false,
            providerOptions: {},
            viewport: invalidPreset,
          },
        ],
      });
      expect(() =>
        validateBrowserConfig(makeContext([invalidPresetProject])),
      ).toThrow(/browser\.viewport must be a valid preset id/);
    }
  });

  it('accepts multiple headed (project, browser) pairs in one run', () => {
    const context = makeContext([
      makeProject('a', {
        enabled: true,
        instances: [
          {
            browserName: 'chromium',
            headless: false,
            screenshotFailures: false,
            providerOptions: {},
          },
        ],
      }),
      makeProject('b', {
        enabled: true,
        instances: [
          {
            browserName: 'firefox',
            headless: false,
            screenshotFailures: false,
            providerOptions: {},
          },
        ],
      }),
    ]);
    expect(() => validateBrowserConfig(context)).not.toThrow();
  });

  it('hard-errors v8 coverage for a selected non-Chromium browser, in browser-only and mixed runs', () => {
    const v8Coverage = {
      enabled: true,
      provider: 'v8',
    };
    const browserOnly = makeContext(
      [
        makeProject('p', {
          enabled: true,
          instances: [
            {
              browserName: 'firefox',
              headless: true,
              screenshotFailures: false,
              providerOptions: {},
            },
          ],
        }),
      ],
      v8Coverage,
    );
    expect(() => validateBrowserConfig(browserOnly)).toThrow(
      /Coverage provider 'v8' in browser mode requires Chromium[\s\S]*Switch to coverage\.provider: 'istanbul'|select Chromium only/,
    );

    const mixed = makeContext(
      [
        makeProject('p', {
          enabled: true,
          instances: [
            {
              browserName: 'firefox',
              headless: true,
              screenshotFailures: false,
              providerOptions: {},
            },
          ],
        }),
        makeProject('node', { enabled: false }),
      ],
      v8Coverage,
    );
    expect(() => validateBrowserConfig(mixed)).toThrow(
      /Coverage provider 'v8' in browser mode requires Chromium/,
    );
  });

  it('passes a mixed run where every selected browser is chromium', () => {
    const context = makeContext([
      makeProject('p', { enabled: true }),
      makeProject('node', { enabled: false }),
    ]);
    expect(() => validateBrowserConfig(context)).not.toThrow();
  });

  it('rejects non-plain browser.providerOptions before resolving instances', () => {
    const context = makeContext([
      makeProject('p', {
        enabled: true,
        providerOptions: 'invalid',
      }),
    ]);
    expect(() => validateBrowserConfig(context)).toThrow(
      /browser\.providerOptions must be a plain object/,
    );
  });

  it('validates browser.commands shape, handler types, and reserved keys', () => {
    const nullProtoCommands = Object.assign(Object.create(null), {
      ping: () => 'pong',
    });
    expect(() =>
      validateBrowserConfig(
        makeContext([
          makeProject('p', {
            enabled: true,
            commands: { ping: () => 'pong' },
          }),
          makeProject('q', {
            enabled: true,
            commands: nullProtoCommands,
          }),
        ]),
      ),
    ).not.toThrow();

    class CustomCommands {}
    for (const invalid of ['bad', ['fn'], null, new CustomCommands()]) {
      expect(() =>
        validateBrowserConfig(
          makeContext([
            makeProject('p', {
              enabled: true,
              commands: invalid,
            }),
          ]),
        ),
      ).toThrow(/browser\.commands must be a plain object/);
    }

    expect(() =>
      validateBrowserConfig(
        makeContext([
          makeProject('p', {
            enabled: true,
            commands: { notAFunction: 42 },
          }),
        ]),
      ),
    ).toThrow(/browser\.commands\.notAFunction must be a function/);

    for (const reserved of ['then', 'constructor', 'toString', 'toJSON']) {
      expect(() =>
        validateBrowserConfig(
          makeContext([
            makeProject('p', {
              enabled: true,
              commands: { [reserved]: () => {} },
            }),
          ]),
        ),
      ).toThrow(/is reserved and cannot be used as a command name/);
    }

    expect(() =>
      validateBrowserConfig(
        makeContext([
          makeProject('p', {
            enabled: true,
            commands: { '   ': () => {} },
          }),
        ]),
      ),
    ).toThrow(/browser\.commands keys must be non-empty strings/);
  });

  it('rejects project-name collisions with multi-browser labels even when filtered to one browser', () => {
    const colliding = makeProject('web (chromium)', { enabled: false });
    const unfiltered = makeContext([
      makeProject('web', {
        enabled: true,
        instances: [{ browserName: 'chromium' }, { browserName: 'firefox' }],
      }),
      colliding,
    ]);
    expect(() => validateBrowserConfig(unfiltered)).toThrow(
      /Project name "web \(chromium\)" is used twice/,
    );

    const filtered = makeContext([
      makeProject('web', {
        enabled: true,
        instances: [{ browserName: 'chromium' }, { browserName: 'firefox' }],
        cliInstances: ['chromium'],
      }),
      colliding,
    ]);
    expect(() => validateBrowserConfig(filtered)).toThrow(
      /Project name "web \(chromium\)" is used twice/,
    );
  });

  it('accepts v8 coverage across multiple named chromium instances and rejects named non-chromium instances', () => {
    const v8Coverage = { enabled: true, provider: 'v8' };
    const multiChromium = makeContext(
      [
        makeProject('web', {
          enabled: true,
          instances: [
            { browserName: 'chromium', name: 'desktop' },
            { browserName: 'chromium', name: 'mobile' },
          ],
        }),
      ],
      v8Coverage,
    );
    expect(() => validateBrowserConfig(multiChromium)).not.toThrow();

    const namedFirefox = makeContext(
      [
        makeProject('web', {
          enabled: true,
          instances: [{ browserName: 'firefox', name: 'ff-mobile' }],
        }),
      ],
      v8Coverage,
    );
    expect(() => validateBrowserConfig(namedFirefox)).toThrow(
      /Project "web" selects "ff-mobile" \(firefox\)/,
    );
  });

  it('rejects reported name collisions involving custom instance names', () => {
    const singleNamedCollision = makeContext([
      makeProject('web', {
        enabled: true,
        instances: [{ browserName: 'chromium', name: 'mobile' }],
      }),
      makeProject('web (mobile)', { enabled: false }),
    ]);
    expect(() => validateBrowserConfig(singleNamedCollision)).toThrow(
      /Project name "web \(mobile\)" is used twice/,
    );

    const crossProjectInstanceCollision = makeContext([
      makeProject('web', {
        enabled: true,
        instances: [{ browserName: 'chromium', name: 'a) (b' }],
      }),
      makeProject('web (a)', {
        enabled: true,
        instances: [{ browserName: 'chromium', name: 'b' }],
      }),
    ]);
    expect(() => validateBrowserConfig(crossProjectInstanceCollision)).toThrow(
      /Project name "web \(a\) \(b\)" is used twice/,
    );
  });

  it('validates dynamic watch coverage updates with validateBrowserCoverageConfig', () => {
    const chromiumContext = makeContext([
      makeProject('web', { enabled: true }),
    ]);
    const firefoxContext = makeContext([
      makeProject('web', {
        enabled: true,
        instances: [
          {
            browserName: 'firefox',
            headless: true,
            screenshotFailures: false,
            providerOptions: {},
          },
        ],
      }),
    ]);

    const enabledV8 = { enabled: true, provider: 'v8' } as any;
    const disabledV8 = { enabled: false, provider: 'v8' } as any;

    expect(() =>
      validateBrowserCoverageConfig(chromiumContext, disabledV8, null),
    ).not.toThrow();
    expect(() =>
      validateBrowserCoverageConfig(chromiumContext, enabledV8, {
        supportsBrowserCoverage: true,
      } as any),
    ).not.toThrow();
    expect(() =>
      validateBrowserCoverageConfig(chromiumContext, enabledV8, {
        supportsBrowserCoverage: false,
      } as any),
    ).toThrow(/does not support Chromium Browser Mode coverage/);
    expect(() =>
      validateBrowserCoverageConfig(firefoxContext, enabledV8, {
        supportsBrowserCoverage: true,
      } as any),
    ).toThrow(/Coverage provider 'v8' in browser mode requires Chromium/);

    const mixedInstancesContext = makeContext([
      makeProject('web', {
        enabled: true,
        instances: [
          {
            browserName: 'chromium',
            headless: true,
            screenshotFailures: false,
            providerOptions: {},
          },
          {
            browserName: 'firefox',
            headless: true,
            screenshotFailures: false,
            providerOptions: {},
          },
        ],
      }),
    ]);
    expect(() =>
      validateBrowserCoverageConfig(
        mixedInstancesContext,
        enabledV8,
        { supportsBrowserCoverage: true } as any,
        ['web (chromium)'],
      ),
    ).not.toThrow();
    expect(() =>
      validateBrowserCoverageConfig(
        mixedInstancesContext,
        enabledV8,
        { supportsBrowserCoverage: true } as any,
        ['web (firefox)'],
      ),
    ).toThrow(/Coverage provider 'v8' in browser mode requires Chromium/);
  });
});
