import { join } from 'pathe';
import { Rstest } from '../../src/core/rstest';
import type { RstestConfig } from '../../src/types';

// Mock std-env to ensure consistent snapshot across environments
rs.mock('std-env', () => ({
  isCI: false,
  detectAgent: () => ({}),
}));

process.env.DEBUG = 'false';

beforeEach(() => {
  rs.stubEnv('DISPLAY', ':99');
  rs.stubEnv('WAYLAND_DISPLAY', undefined);
  rs.stubEnv('ANTIGRAVITY_AGENT', undefined);
});

afterEach(() => {
  rs.unstubAllEnvs();
});

const rootPath = join(__dirname, '../..');

describe('rstest context', () => {
  it.each([-1, '500', NaN, 2_147_483_648])(
    'rejects invalid teardownTimeout: %s',
    (teardownTimeout) => {
      expect(
        () =>
          new Rstest(
            { cwd: __dirname, command: 'run', projects: [] },
            // Deliberately exercise invalid user configuration from JavaScript.
            { teardownTimeout } as RstestConfig,
          ),
      ).toThrow(
        '`teardownTimeout` must be a non-negative number no larger than 2147483647, or Infinity to never force the exit.',
      );
    },
  );

  it.each([0, 2_147_483_647, Infinity])(
    'accepts teardownTimeout: %s',
    (teardownTimeout) => {
      const context = new Rstest(
        { cwd: __dirname, command: 'run', projects: [] },
        { teardownTimeout },
      );
      expect(context.normalizedConfig.teardownTimeout).toBe(teardownTimeout);
    },
  );

  it('uses a longer default test timeout for browser projects', () => {
    const browserContext = new Rstest(
      {
        cwd: rootPath,
        command: 'run',
        projects: [],
      },
      { browser: { enabled: true, provider: 'playwright' } },
    );
    const nodeContext = new Rstest(
      {
        cwd: rootPath,
        command: 'run',
        projects: [],
      },
      {},
    );
    const explicitContext = new Rstest(
      {
        cwd: rootPath,
        command: 'run',
        projects: [],
      },
      { browser: { enabled: true, provider: 'playwright' }, testTimeout: 2000 },
    );

    expect(browserContext.normalizedConfig.testTimeout).toBe(15000);
    expect(browserContext.normalizedConfig.expect.poll.timeout).toBe(5000);
    expect(nodeContext.normalizedConfig.testTimeout).toBe(5000);
    expect(nodeContext.normalizedConfig.expect.poll.timeout).toBe(1000);
    expect(explicitContext.normalizedConfig.testTimeout).toBe(2000);
    expect(explicitContext.normalizedConfig.expect.poll.timeout).toBe(5000);

    const explicitPollContext = new Rstest(
      {
        cwd: rootPath,
        command: 'run',
        projects: [],
      },
      {
        browser: { enabled: true, provider: 'playwright' },
        expect: { poll: { timeout: 2000 } },
      },
    );

    expect(explicitPollContext.normalizedConfig.expect.poll.timeout).toBe(2000);
  });

  it('should generate rstest context correctly', async () => {
    const rstestContext = new Rstest(
      {
        cwd: rootPath,
        command: 'run',
        projects: [],
      },
      {},
    );

    expect(rstestContext.projects[0]!.normalizedConfig).toMatchSnapshot();
  });

  it('should generate rstest context correctly with multiple projects', async () => {
    const rstestContext = new Rstest(
      {
        cwd: rootPath,
        command: 'run',
        projects: [
          {
            config: {
              root: join(rootPath, 'test-project'),
              name: 'test-project',
              include: ['<rootDir>/tests/**/*.test.ts'],
              setupFiles: '<rootDir>/scripts/rstest.setup.ts',
            },
          },
          {
            config: {
              root: 'test-project1',
              name: 'test-project1',
              setupFiles: ['<rootDir>/scripts/rstest.setup.ts'],
            },
          },
        ],
      },
      {},
    );

    expect(rstestContext.projects[0]!.normalizedConfig).toMatchSnapshot();
    expect(rstestContext.projects[1]!.normalizedConfig).toMatchSnapshot();
  });

  it('propagates the global-only resolveSnapshotPath into every project config', () => {
    const resolveSnapshotPath = (testPath: string, snapExtension: string) =>
      join(rootPath, 'custom-snapshots', `${testPath}${snapExtension}`);

    const rstestContext = new Rstest(
      {
        cwd: rootPath,
        command: 'run',
        projects: [
          { config: { root: join(rootPath, 'a'), name: 'a' } },
          { config: { root: join(rootPath, 'b'), name: 'b' } },
        ],
      },
      { resolveSnapshotPath },
    );

    // `resolveSnapshotPath` is global-only (omitted from ProjectConfig), so each
    // project must inherit the root resolver — otherwise the node pool resolves
    // per-project snapshots to the DEFAULT path while the browser host (which
    // reads root) honors the custom one. Both executors must agree.
    for (const project of rstestContext.projects) {
      expect(project.normalizedConfig.resolveSnapshotPath).toBe(
        resolveSnapshotPath,
      );
    }
  });

  it('propagates the global-only onConsoleLog into every project config', () => {
    const onConsoleLog = () => false;

    const rstestContext = new Rstest(
      {
        cwd: rootPath,
        command: 'run',
        projects: [
          { config: { root: join(rootPath, 'a'), name: 'a' } },
          { config: { root: join(rootPath, 'b'), name: 'b' } },
        ],
      },
      { onConsoleLog },
    );

    // `onConsoleLog` is global-only (omitted from ProjectConfig). The per-project
    // event pump (RunnerEventSink) reads it per-project, so without propagation
    // the node pool ignores the root filter in multi-project runs while the
    // browser host (reads root) honors it. Both executors must agree.
    for (const project of rstestContext.projects) {
      expect(project.normalizedConfig.onConsoleLog).toBe(onConsoleLog);
    }
  });

  it('propagates global-only passWithNoTests, onlyFailures, and update into every project config', () => {
    const rstestContext = new Rstest(
      {
        cwd: rootPath,
        command: 'run',
        projects: [
          { config: { root: join(rootPath, 'a'), name: 'a' } },
          {
            config: {
              root: join(rootPath, 'b'),
              name: 'b',
              passWithNoTests: false,
              onlyFailures: false,
              update: false,
            },
          },
        ],
      },
      {
        passWithNoTests: true,
        onlyFailures: true,
        update: true,
      },
    );

    for (const project of rstestContext.projects) {
      expect(project.normalizedConfig.passWithNoTests).toBe(true);
      expect(project.normalizedConfig.onlyFailures).toBe(true);
      expect(project.normalizedConfig.update).toBe(true);
    }
  });

  it('preserves the silent value of each project', () => {
    const rstestContext = new Rstest(
      {
        cwd: rootPath,
        command: 'run',
        projects: [
          {
            config: { root: join(rootPath, 'a'), name: 'a', silent: true },
          },
          {
            config: {
              root: join(rootPath, 'b'),
              name: 'b',
              silent: 'passed-only',
            },
          },
          { config: { root: join(rootPath, 'c'), name: 'c' } },
        ],
      },
      { silent: true },
    );

    expect(
      rstestContext.projects.map((project) => project.normalizedConfig.silent),
    ).toEqual([true, 'passed-only', false]);
  });

  it('preserves the allowOnly value of each project', () => {
    const rstestContext = new Rstest(
      {
        cwd: rootPath,
        command: 'run',
        projects: [
          {
            config: { root: join(rootPath, 'a'), name: 'a', allowOnly: true },
          },
          {
            config: { root: join(rootPath, 'b'), name: 'b', allowOnly: false },
          },
          { config: { root: join(rootPath, 'c'), name: 'c' } },
        ],
      },
      { allowOnly: false },
    );

    expect(
      rstestContext.projects.map(
        (project) => project.normalizedConfig.allowOnly,
      ),
    ).toEqual([true, false, true]);
  });
});
