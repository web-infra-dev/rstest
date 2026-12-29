import { withTempDir } from '../helpers/tempDir';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalize } from 'pathe';
import { groupProjectEntriesByEnvironment } from '../../src/core/environment/environmentGroups';
import { createProjectPlanState } from '../../src/core/execution/projectPlan';
import type {
  InternalContext,
  InternalProjectContext,
  ProjectEntries,
} from '../../src/types';
import {
  applyEnvironmentComment,
  parseEnvironmentComment,
  parseEnvironmentCommentFromFile,
} from '../../src/utils/environmentComments';

const fixturesRoot = path.join(process.cwd(), 'packages/core/tests/fixtures');

const createProject = (): InternalProjectContext => ({
  name: 'default',
  environmentName: 'default',
  rootPath: fixturesRoot,
  outputModule: true,
  _globalSetups: false,
  normalizedConfig: {
    name: 'default',
    root: fixturesRoot,
    setupFiles: [],
    globalSetup: ['./global-setup.ts'],
    testEnvironment: {
      name: 'node',
    },
    browser: {
      enabled: false,
      provider: 'playwright',
      headless: true,
      strictPort: false,
      providerOptions: {},
    },
  } as unknown as InternalProjectContext['normalizedConfig'],
});

describe('environment comments', () => {
  it('keeps the watch shard stable when runtime filters change', async () => {
    await withTempDir('rstest-watch-shard-', async (root) => {
      for (const name of ['a', 'b', 'c', 'd']) {
        writeFileSync(path.join(root, `${name}.test.ts`), `// ${name}\n`);
      }

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['*.test.ts'],
          exclude: { patterns: [], override: false },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: { shard: { index: 1, count: 2 } },
        fileFilters: ['b.test.ts', 'd.test.ts'],
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: true,
      });

      await planState.resolveRunnableProjects();

      expect(await planState.globTestSourceEntries('default')).toEqual({
        'a~test~ts': normalize(path.join(root, 'a.test.ts')),
        'c~test~ts': normalize(path.join(root, 'c.test.ts')),
      });

      context.fileFilters = undefined;
      expect(await planState.globTestSourceEntries('default')).toEqual({
        'a~test~ts': normalize(path.join(root, 'a.test.ts')),
        'c~test~ts': normalize(path.join(root, 'c.test.ts')),
      });
    });
  });

  it('pre-scans watch environment partitions outside startup filters', async () => {
    await withTempDir('rstest-watch-environment-', async (root) => {
      writeFileSync(path.join(root, 'base.test.ts'), '// base\n');
      writeFileSync(
        path.join(root, 'dom.test.ts'),
        '// @rstest-environment jsdom\n',
      );

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['*.test.ts'],
          exclude: { patterns: [], override: false },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {},
        fileFilters: ['base.test.ts'],
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: true,
      });

      await planState.resolveRunnableProjects();
      const plan = planState.getPlan();
      expect(plan.projects).toHaveLength(2);
      expect(
        plan.projects.some(
          (item) => item.normalizedConfig.testEnvironment.name === 'jsdom',
        ),
      ).toBe(true);
      expect(
        plan.nodeProjectsToRun.some(
          (item) => item.normalizedConfig.testEnvironment.name === 'jsdom',
        ),
      ).toBe(true);
    });
  });

  it('parses rstest environment and options comments', () => {
    expect(
      parseEnvironmentComment(`/**
 * @rstest-environment jsdom
 * @rstest-environment-options { "url": "https://example.test/" }
 */`),
    ).toEqual({
      name: 'jsdom',
      options: {
        url: 'https://example.test/',
      },
    });
  });

  it('parses vitest and jest aliases', () => {
    expect(parseEnvironmentComment('// @vitest-environment happy-dom')).toEqual(
      {
        name: 'happy-dom',
      },
    );
    expect(parseEnvironmentComment('// @jest-environment node')).toEqual({
      name: 'node',
    });
  });

  it('ignores environment markers inside code strings', () => {
    expect(
      parseEnvironmentComment(`
const packageName = '@rstest/core';
describe('resolveTestEnvironmentFromTarget', () => {});
const jsdom = '// @rstest-environment jsdom';
`),
    ).toBeNull();
  });

  it('keeps reading comments after regex literals with quotes', () => {
    expect(
      parseEnvironmentComment(`
const regexp = /"/;
// @rstest-environment jsdom
`),
    ).toEqual({
      name: 'jsdom',
    });
  });

  it('parses CRLF line comments without a final newline', () => {
    expect(
      parseEnvironmentComment(
        '// @rstest-environment jsdom\r\n// @rstest-environment-options { "url": "https://example.test/" }\r',
      ),
    ).toEqual({
      name: 'jsdom',
      options: {
        url: 'https://example.test/',
      },
    });
  });

  it('merges options when comment keeps the base environment', () => {
    expect(
      applyEnvironmentComment(
        {
          name: 'jsdom',
          prebundle: false,
          options: {
            url: 'https://base.test/',
            pretendToBeVisual: true,
          },
        },
        {
          options: {
            url: 'https://comment.test/',
          },
        },
      ),
    ).toEqual({
      name: 'jsdom',
      prebundle: false,
      options: {
        url: 'https://comment.test/',
        pretendToBeVisual: true,
      },
    });
  });

  it('preserves the project prebundle policy when a comment changes the environment', () => {
    expect(
      applyEnvironmentComment(
        {
          name: 'jsdom',
          prebundle: false,
          options: {
            url: 'https://base.test/',
          },
        },
        {
          name: 'happy-dom',
        },
      ),
    ).toEqual({
      name: 'happy-dom',
      prebundle: false,
    });
  });

  it('rejects unsupported environments', () => {
    expect(() =>
      parseEnvironmentComment(
        '// @rstest-environment custom',
        'custom.test.ts',
      ),
    ).toThrow(
      'Unsupported test environment "custom" in custom.test.ts. Supported environments: node, jsdom, happy-dom.',
    );
  });

  it('rejects invalid options json with file path', () => {
    expect(() =>
      parseEnvironmentComment(
        '// @rstest-environment-options { invalid }',
        'invalid.test.ts',
      ),
    ).toThrow(/Failed to parse test environment options in invalid\.test\.ts/);
  });

  it('reads comments from the file head', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const file = path.join(root, 'index.test.ts');
      writeFileSync(file, '// @rstest-environment jsdom\n');
      await expect(parseEnvironmentCommentFromFile(file)).resolves.toEqual({
        name: 'jsdom',
      });
    });
  });

  it('ignores virtual entries without physical files', async () => {
    await expect(
      parseEnvironmentCommentFromFile('/virtual/missing.test.ts'),
    ).resolves.toBeNull();
  });

  it('preserves global setup claims across synthetic environment groups', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project = createProject();
      project._globalSetups = true;

      const grouped = await groupProjectEntriesByEnvironment({
        entriesCache: new Map([
          [
            project.environmentName,
            {
              entries: {
                node: nodeFile,
                jsdom: jsdomFile,
              },
            },
          ],
        ]),
        projects: [project],
      });

      expect(grouped.changed).toBe(true);
      expect(grouped.projects).toHaveLength(2);
      expect(grouped.projects.every((item) => item._globalSetups)).toBe(true);
    });
  });

  it('marks only one synthetic environment group eligible for global setup', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project = createProject();

      const grouped = await groupProjectEntriesByEnvironment({
        entriesCache: new Map([
          [
            project.environmentName,
            {
              entries: {
                node: nodeFile,
                jsdom: jsdomFile,
              },
            },
          ],
        ]),
        projects: [project],
      });

      expect(grouped.changed).toBe(true);
      expect(grouped.projects).toHaveLength(2);
      expect(grouped.projects.map((item) => item._globalSetups)).toEqual([
        false,
        true,
      ]);
    });
  });

  it('keeps the base environment group eligible for global setup regardless of file order', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project = createProject();

      const grouped = await groupProjectEntriesByEnvironment({
        entriesCache: new Map([
          [
            project.environmentName,
            {
              entries: {
                jsdom: jsdomFile,
                node: nodeFile,
              },
            },
          ],
        ]),
        projects: [project],
      });

      expect(grouped.changed).toBe(true);
      expect(
        grouped.projects.map((item) => ({
          environmentName: item.environmentName,
          globalSetupsClaimed: item._globalSetups,
        })),
      ).toEqual([
        {
          environmentName: 'default-environment-1',
          globalSetupsClaimed: true,
        },
        {
          environmentName: 'default',
          globalSetupsClaimed: false,
        },
      ]);
    });
  });

  it('preserves the base project name for files without environment comments', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project = createProject();

      const grouped = await groupProjectEntriesByEnvironment({
        entriesCache: new Map([
          [
            project.environmentName,
            {
              entries: {
                node: nodeFile,
                jsdom: jsdomFile,
              },
            },
          ],
        ]),
        projects: [project],
      });

      expect(grouped.changed).toBe(true);
      expect(grouped.projects.map((item) => item.name)).toEqual([
        'default',
        'default-environment-1',
      ]);
      expect(grouped.projects.map((item) => item.environmentName)).toEqual([
        'default',
        'default-environment-1',
      ]);
      expect(grouped.entriesCache.get('default')?.entries).toEqual({
        node: nodeFile,
      });
    });
  });

  it('creates a synthetic environment when all files override the environment', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project = createProject();

      const grouped = await groupProjectEntriesByEnvironment({
        entriesCache: new Map([
          [
            project.environmentName,
            {
              entries: {
                jsdom: jsdomFile,
              },
            },
          ],
        ]),
        projects: [project],
      });

      expect(grouped.changed).toBe(true);
      expect(grouped.projects.map((item) => item.name)).toEqual([
        'default-environment-1',
      ]);
      expect(grouped.projects.map((item) => item.environmentName)).toEqual([
        'default-environment-1',
      ]);
      expect(grouped.projects[0]!.normalizedConfig.testEnvironment).toEqual({
        name: 'jsdom',
      });
      expect(
        grouped.entriesCache.get('default-environment-1')?.entries,
      ).toEqual({ jsdom: jsdomFile });
    });
  });

  it('does not split projects when environment markers only appear in code strings', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const file = path.join(root, 'code-string.test.ts');
      writeFileSync(
        file,
        `const packageName = '@rstest/core';
describe('resolveTestEnvironmentFromTarget', () => {});
const jsdom = '// @rstest-environment jsdom';
`,
      );

      const project = createProject();

      const grouped = await groupProjectEntriesByEnvironment({
        entriesCache: new Map([
          [
            project.environmentName,
            {
              entries: {
                file,
              },
            },
          ],
        ]),
        projects: [project],
      });

      expect(grouped.changed).toBe(false);
      expect(grouped.projects).toEqual([project]);
      expect(
        grouped.entriesCache.get(project.environmentName)?.entries,
      ).toEqual({
        file,
      });
    });
  });

  it('refreshes environment partitions from the source project under shard', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'a.test.ts');
      const jsdomFile = path.join(root, 'b.test.ts');
      const newNodeFile = path.join(root, 'c.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');
      writeFileSync(newNodeFile, '// new node test\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['a.test.ts', 'b.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {
          shard: {
            index: 1,
            count: 1,
          },
        },
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await planState.resolveRunnableProjects();
      for (const item of context.projects) {
        item.normalizedConfig.include = ['a.test.ts', 'b.test.ts', 'c.test.ts'];
      }

      const refreshed = await planState.resolveRunnableProjects();

      expect(refreshed.entriesCache.get('default')?.entries).toEqual({
        'a~test~ts': normalize(nodeFile),
        'c~test~ts': normalize(newNodeFile),
      });
      expect(
        refreshed.entriesCache.get('default-environment-1')?.entries,
      ).toEqual({
        'b~test~ts': normalize(jsdomFile),
      });
    });
  });

  it('keeps dynamic watch entries in their environment partition', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      const addedJsdomFile = path.join(root, 'added-jsdom.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['*.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: true,
      });

      await planState.resolveRunnableProjects();
      writeFileSync(
        addedJsdomFile,
        '// @rstest-environment jsdom\n// added during watch\n',
      );

      await expect(planState.globTestSourceEntries('default')).resolves.toEqual(
        {
          'node~test~ts': normalize(nodeFile),
        },
      );
      await expect(
        planState.globTestSourceEntries('default-environment-1'),
      ).resolves.toEqual({
        'added-jsdom~test~ts': normalize(addedJsdomFile),
        'jsdom~test~ts': normalize(jsdomFile),
      });
    });
  });

  it('preserves a modified base environment when refreshing partitions', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['*.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await planState.resolveRunnableProjects();
      const baseProject = context.projects.find(
        (item) => item.environmentName === 'default',
      )!;
      baseProject.normalizedConfig.testEnvironment = { name: 'happy-dom' };

      const refreshed = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(
        refreshed.projects.find((item) => item.environmentName === 'default')
          ?.normalizedConfig.testEnvironment,
      ).toEqual({ name: 'happy-dom' });
      expect(refreshed.entriesCache.get('default')?.entries).toEqual({
        'node~test~ts': normalize(nodeFile),
      });
      expect(
        refreshed.entriesCache.get('default-environment-1')?.entries,
      ).toEqual({
        'jsdom~test~ts': normalize(jsdomFile),
      });
    });
  });

  it('keeps project names unique when refreshing renamed partitions', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const implicitJsdomFile = path.join(root, 'implicit-jsdom.test.ts');
      const initialNodeFile = path.join(root, 'initial-node.test.ts');
      const explicitJsdomFile = path.join(root, 'explicit-jsdom.test.ts');
      const explicitNodeFile = path.join(root, 'explicit-node.test.ts');
      writeFileSync(implicitJsdomFile, '// implicit jsdom test\n');
      writeFileSync(initialNodeFile, '// initial node test\n');
      writeFileSync(explicitJsdomFile, '// @rstest-environment jsdom\n');
      writeFileSync(explicitNodeFile, '// @rstest-environment node\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['initial-node.test.ts', 'explicit-jsdom.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await planState.resolveRunnableProjects();
      for (const item of context.projects) {
        item.normalizedConfig.include = [
          'implicit-jsdom.test.ts',
          'explicit-jsdom.test.ts',
          'explicit-node.test.ts',
        ];
        item.normalizedConfig.testEnvironment = { name: 'jsdom' };
      }

      const refreshed = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(
        refreshed.projects.map((item) => ({
          name: item.name,
          normalizedName: item.normalizedConfig.name,
          environmentName: item.environmentName,
          testEnvironment: item.normalizedConfig.testEnvironment,
        })),
      ).toEqual([
        {
          name: 'default-environment-1',
          normalizedName: 'default-environment-1',
          environmentName: 'default-environment-1',
          testEnvironment: { name: 'jsdom' },
        },
        {
          name: 'default-environment-2',
          normalizedName: 'default-environment-2',
          environmentName: 'default-environment-2',
          testEnvironment: { name: 'node' },
        },
      ]);
      expect(
        refreshed.entriesCache.get('default-environment-1')?.entries,
      ).toEqual({
        'explicit-jsdom~test~ts': normalize(explicitJsdomFile),
        'implicit-jsdom~test~ts': normalize(implicitJsdomFile),
      });
      expect(
        refreshed.entriesCache.get('default-environment-2')?.entries,
      ).toEqual({
        'explicit-node~test~ts': normalize(explicitNodeFile),
      });
    });
  });

  it('ignores invalid environment comments before config hooks can exclude them', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const invalidFile = path.join(root, 'invalid.test.ts');
      const validFile = path.join(root, 'valid.test.ts');
      writeFileSync(invalidFile, '// @rstest-environment custom\n');
      writeFileSync(validFile, '// valid test\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['*.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await expect(planState.resolveRunnableProjects()).resolves.toBeTruthy();
      context.projects[0]!.normalizedConfig.include = ['valid.test.ts'];

      const refreshed = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(refreshed.entriesCache.get('default')?.entries).toEqual({
        'valid~test~ts': normalize(validFile),
      });
    });
  });

  it('keeps browser entries when refreshing node environment partitions', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      const browserFile = path.join(root, 'browser.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');
      writeFileSync(browserFile, '// @rstest-environment jsdom\n');

      const nodeProject: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['node.test.ts', 'jsdom.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const browserProject: InternalProjectContext = {
        ...createProject(),
        name: 'browser',
        environmentName: 'browser',
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          name: 'browser',
          root,
          include: ['browser.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
          browser: {
            ...createProject().normalizedConfig.browser,
            enabled: true,
          },
        },
      };
      const context = {
        rootPath: root,
        projects: [browserProject, nodeProject],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await planState.resolveRunnableProjects();
      const refreshed = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(refreshed.entriesCache.get('browser')?.entries).toEqual({
        'browser~test~ts': normalize(browserFile),
      });
    });
  });

  it('recreates a missing base partition when refreshed entries need it', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['jsdom.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {
          shard: {
            index: 1,
            count: 1,
          },
        },
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await planState.resolveRunnableProjects();
      for (const item of context.projects) {
        item.normalizedConfig.include = ['node.test.ts', 'jsdom.test.ts'];
      }

      const refreshed = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(
        refreshed.projects.map((item) => item.environmentName).sort(),
      ).toEqual(['default', 'default-environment-1']);
      expect(refreshed.entriesCache.get('default')?.entries).toEqual({
        'node~test~ts': normalize(nodeFile),
      });
      expect(
        refreshed.entriesCache.get('default-environment-1')?.entries,
      ).toEqual({
        'jsdom~test~ts': normalize(jsdomFile),
      });
    });
  });

  it('preserves synthetic project discovery changes during refresh', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      const newJsdomFile = path.join(root, 'new-jsdom.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');
      writeFileSync(newJsdomFile, '// @rstest-environment jsdom\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['node.test.ts', 'jsdom.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await planState.resolveRunnableProjects();
      const jsdomProject = context.projects.find(
        (item) => item.environmentName === 'default-environment-1',
      )!;
      jsdomProject.normalizedConfig.include = [
        'jsdom.test.ts',
        'new-jsdom.test.ts',
      ];

      const refreshed = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(
        refreshed.entriesCache.get('default-environment-1')?.entries,
      ).toEqual({
        'jsdom~test~ts': normalize(jsdomFile),
        'new-jsdom~test~ts': normalize(newJsdomFile),
      });
      expect(refreshed.entriesCache.get('default')?.entries).toEqual({
        'node~test~ts': normalize(nodeFile),
      });
    });
  });

  it('preserves claimed global setup when refresh recreates the base partition', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['jsdom.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: true,
      });

      await planState.resolveRunnableProjects();
      context.projects[0]!._globalSetups = true;
      context.projects[0]!.normalizedConfig.include = [
        'node.test.ts',
        'jsdom.test.ts',
      ];

      const refreshed = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(
        refreshed.projects
          .map((item) => ({
            environmentName: item.environmentName,
            globalSetupsClaimed: item._globalSetups,
          }))
          .sort((a, b) => a.environmentName.localeCompare(b.environmentName)),
      ).toEqual([
        {
          environmentName: 'default',
          globalSetupsClaimed: true,
        },
        {
          environmentName: 'default-environment-1',
          globalSetupsClaimed: true,
        },
      ]);
    });
  });

  it('preserves a modified base environment for option-only partitions', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const file = path.join(root, 'options.test.ts');
      writeFileSync(
        file,
        '// @rstest-environment-options { "url": "https://example.test/" }\n',
      );

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['*.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await planState.resolveRunnableProjects();
      context.projects[0]!.normalizedConfig.testEnvironment = {
        name: 'happy-dom',
      };

      const refreshed = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(refreshed.projects).toHaveLength(1);
      expect(refreshed.projects[0]!.normalizedConfig.testEnvironment).toEqual({
        name: 'happy-dom',
        options: {
          url: 'https://example.test/',
        },
      });
      expect(
        refreshed.entriesCache.get('default-environment-1')?.entries,
      ).toEqual({
        'options~test~ts': normalize(file),
      });
    });
  });

  it('moves implicit entries when the base environment changes during refresh', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const implicitNodeFile = path.join(root, 'implicit-node.test.ts');
      const explicitNodeFile = path.join(root, 'explicit-node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      writeFileSync(implicitNodeFile, '// implicit node test\n');
      writeFileSync(explicitNodeFile, '// @rstest-environment node\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['*.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await planState.resolveRunnableProjects();
      const baseProject = context.projects.find(
        (item) => item.environmentName === 'default',
      )!;
      baseProject.normalizedConfig.testEnvironment = { name: 'happy-dom' };

      const refreshed = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(
        refreshed.projects.map((item) => ({
          environmentName: item.environmentName,
          testEnvironment: item.normalizedConfig.testEnvironment,
        })),
      ).toEqual([
        {
          environmentName: 'default-environment-2',
          testEnvironment: { name: 'node' },
        },
        {
          environmentName: 'default',
          testEnvironment: { name: 'happy-dom' },
        },
        {
          environmentName: 'default-environment-1',
          testEnvironment: { name: 'jsdom' },
        },
      ]);
      expect(refreshed.entriesCache.get('default')?.entries).toEqual({
        'implicit-node~test~ts': normalize(implicitNodeFile),
      });
      const allEntries = Object.assign(
        {},
        ...Array.from(refreshed.entriesCache.values()).map(
          (item) => item.entries,
        ),
      );

      expect(allEntries).toMatchObject({
        'explicit-node~test~ts': normalize(explicitNodeFile),
        'jsdom~test~ts': normalize(jsdomFile),
      });
    });
  });

  it('recomputes global setup owner when refresh removes the base partition', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['*.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await planState.resolveRunnableProjects();
      for (const item of context.projects) {
        item.normalizedConfig.include = ['jsdom.test.ts'];
      }

      const refreshed = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(refreshed.projects).toHaveLength(1);
      expect(refreshed.projects[0]).toMatchObject({
        environmentName: 'default-environment-1',
        _globalSetups: false,
      });
      expect(
        refreshed.entriesCache.get('default-environment-1')?.entries,
      ).toEqual({
        'jsdom~test~ts': normalize(jsdomFile),
      });
    });
  });

  it('moves global setup owner to a sharded partition with entries', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'a.test.ts');
      const jsdomFile = path.join(root, 'b.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['*.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {
          shard: {
            index: 2,
            count: 2,
          },
        },
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await planState.resolveRunnableProjects();
      const refreshed = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(refreshed.entriesCache.get('default')?.entries).toEqual({});
      expect(
        refreshed.entriesCache.get('default-environment-1')?.entries,
      ).toEqual({
        'b~test~ts': normalize(jsdomFile),
      });
      expect(
        refreshed.projects.map((item) => ({
          environmentName: item.environmentName,
          globalSetupsClaimed: item._globalSetups,
        })),
      ).toEqual([
        {
          environmentName: 'default',
          globalSetupsClaimed: true,
        },
        {
          environmentName: 'default-environment-1',
          globalSetupsClaimed: false,
        },
      ]);
    });
  });

  it('refreshes sharded browser entries after an environment partition refresh', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'a.test.ts');
      const jsdomFile = path.join(root, 'c.test.ts');
      const browserFile = path.join(root, 'b.test.ts');
      const otherBrowserFile = path.join(root, 'd.test.ts');
      const newBrowserFile = path.join(root, 'e.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');
      writeFileSync(browserFile, '// browser test\n');
      writeFileSync(otherBrowserFile, '// other browser test\n');
      writeFileSync(newBrowserFile, '// new browser test\n');

      const nodeProject: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['a.test.ts', 'c.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const browserProject: InternalProjectContext = {
        ...createProject(),
        name: 'browser',
        environmentName: 'browser',
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          name: 'browser',
          root,
          include: ['b.test.ts', 'd.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
          browser: {
            ...createProject().normalizedConfig.browser,
            enabled: true,
          },
        },
      };
      const context = {
        rootPath: root,
        projects: [browserProject, nodeProject],
        normalizedConfig: {
          shard: {
            index: 1,
            count: 2,
          },
        },
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({ context, isWatchMode: false });

      const initialPlan = await planState.resolveRunnableProjects();
      expect(initialPlan.entriesCache.get('browser')?.entries).toEqual({});

      for (const item of context.projects) {
        if (item.normalizedConfig.browser.enabled) {
          item.normalizedConfig.include = [
            'e.test.ts',
            'b.test.ts',
            'd.test.ts',
          ];
        }
      }

      const refreshedPlan = await planState.resolveRunnableProjects({
        strictEnvironmentComments: true,
      });

      expect(refreshedPlan.entriesCache.get('browser')?.entries).toEqual({
        'e~test~ts': normalize(newBrowserFile),
      });
    });
  });

  it('validates ignored environment comment errors on the final run plan', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const file = path.join(root, 'invalid.test.ts');
      writeFileSync(file, '// @rstest-environment custom\n');

      const project: InternalProjectContext = {
        ...createProject(),
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          root,
          include: ['*.test.ts'],
          exclude: {
            patterns: [],
            override: false,
          },
          includeSource: [],
        },
      };
      const context = {
        rootPath: root,
        projects: [project],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({
        context,
        isWatchMode: false,
      });

      await expect(planState.resolveRunnableProjects()).resolves.toBeTruthy();
      await expect(planState.validateEnvironmentComments()).rejects.toThrow(
        'Unsupported test environment "custom"',
      );
    });
  });

  it('skips explicit sibling project names when deriving environment groups', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      const explicitFile = path.join(root, 'explicit.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');
      writeFileSync(explicitFile, '// explicit project test\n');

      const makeProject = (name: string): InternalProjectContext => ({
        ...createProject(),
        name,
        environmentName: name,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          name,
        },
      });

      const webProject = makeProject('web');
      const explicitProject = makeProject('web-environment-1');

      const grouped = await groupProjectEntriesByEnvironment({
        entriesCache: new Map<string, ProjectEntries>([
          [
            'web',
            {
              entries: {
                node: nodeFile,
                jsdom: jsdomFile,
              },
            },
          ],
          [
            'web-environment-1',
            {
              entries: {
                explicit: explicitFile,
              },
            },
          ],
        ]),
        projects: [webProject, explicitProject],
      });

      expect(grouped.changed).toBe(true);
      expect(
        grouped.projects.map((item) => ({
          name: item.name,
          normalizedName: item.normalizedConfig.name,
          environmentName: item.environmentName,
        })),
      ).toEqual([
        { name: 'web', normalizedName: 'web', environmentName: 'web' },
        {
          name: 'web-environment-2',
          normalizedName: 'web-environment-2',
          environmentName: 'web-environment-2',
        },
        {
          name: 'web-environment-1',
          normalizedName: 'web-environment-1',
          environmentName: 'web-environment-1',
        },
      ]);
      expect(grouped.entriesCache.get('web')?.entries).toEqual({
        node: nodeFile,
      });
      expect(grouped.entriesCache.get('web-environment-2')?.entries).toEqual({
        jsdom: jsdomFile,
      });
      expect(grouped.entriesCache.get('web-environment-1')?.entries).toEqual({
        explicit: explicitFile,
      });
    });
  });

  it('skips derived names whose sanitized environmentName collides with another project', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      const explicitFile = path.join(root, 'explicit.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');
      writeFileSync(explicitFile, '// explicit project test\n');

      const makeProject = (
        name: string,
        environmentName: string,
      ): InternalProjectContext => ({
        ...createProject(),
        name,
        environmentName,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          name,
        },
      });

      const dottedProject = makeProject('a.b', 'a_b');
      const sanitizedSibling = makeProject(
        'a_b-environment-1',
        'a_b-environment-1',
      );
      const underscoredProject = makeProject('c_d', 'c_d');
      const dottedSibling = makeProject(
        'c.d-environment-1',
        'c_d-environment-1',
      );

      const grouped = await groupProjectEntriesByEnvironment({
        entriesCache: new Map<string, ProjectEntries>([
          ['a_b', { entries: { node: nodeFile, jsdom: jsdomFile } }],
          ['a_b-environment-1', { entries: { explicit: explicitFile } }],
          ['c_d', { entries: { jsdom: jsdomFile } }],
          ['c_d-environment-1', { entries: { explicit: explicitFile } }],
        ]),
        projects: [
          dottedProject,
          sanitizedSibling,
          underscoredProject,
          dottedSibling,
        ],
      });

      expect(
        grouped.projects.map((item) => ({
          name: item.name,
          normalizedName: item.normalizedConfig.name,
          environmentName: item.environmentName,
        })),
      ).toEqual([
        { name: 'a.b', normalizedName: 'a.b', environmentName: 'a_b' },
        {
          name: 'a.b-environment-2',
          normalizedName: 'a.b-environment-2',
          environmentName: 'a_b-environment-2',
        },
        {
          name: 'a_b-environment-1',
          normalizedName: 'a_b-environment-1',
          environmentName: 'a_b-environment-1',
        },
        {
          name: 'c_d-environment-2',
          normalizedName: 'c_d-environment-2',
          environmentName: 'c_d-environment-2',
        },
        {
          name: 'c.d-environment-1',
          normalizedName: 'c.d-environment-1',
          environmentName: 'c_d-environment-1',
        },
      ]);
      expect(grouped.entriesCache.get('a_b-environment-2')?.entries).toEqual({
        jsdom: jsdomFile,
      });
      expect(grouped.entriesCache.get('a_b-environment-1')?.entries).toEqual({
        explicit: explicitFile,
      });
      expect(grouped.entriesCache.get('c_d-environment-2')?.entries).toEqual({
        jsdom: jsdomFile,
      });
      expect(grouped.entriesCache.get('c_d-environment-1')?.entries).toEqual({
        explicit: explicitFile,
      });
    });
  });

  it('reserves browser project names when grouping node environment comments', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const nodeFile = path.join(root, 'node.test.ts');
      const jsdomFile = path.join(root, 'jsdom.test.ts');
      const browserFile = path.join(root, 'browser.test.ts');
      writeFileSync(nodeFile, '// node test\n');
      writeFileSync(jsdomFile, '// @rstest-environment jsdom\n');
      writeFileSync(browserFile, '// browser test\n');

      const nodeProject: InternalProjectContext = {
        ...createProject(),
        name: 'web',
        environmentName: 'web',
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          name: 'web',
          root,
          include: ['node.test.ts', 'jsdom.test.ts'],
          exclude: { patterns: [], override: false },
          includeSource: [],
        },
      };
      const browserProject: InternalProjectContext = {
        ...createProject(),
        name: 'web-environment-1',
        environmentName: 'web-environment-1',
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          name: 'web-environment-1',
          root,
          include: ['browser.test.ts'],
          exclude: { patterns: [], override: false },
          includeSource: [],
          browser: {
            ...createProject().normalizedConfig.browser,
            enabled: true,
          },
        },
      };
      const context = {
        rootPath: root,
        projects: [browserProject, nodeProject],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;

      const planState = createProjectPlanState({ context, isWatchMode: false });
      const plan = await planState.resolveRunnableProjects();

      expect(
        plan.browserProjectsToRun.map((item) => item.environmentName),
      ).toEqual(['web-environment-1']);
      expect(
        plan.nodeProjectsToRun.map((item) => item.environmentName),
      ).toEqual(['web-environment-2', 'web']);
      expect(plan.entriesCache.get('web-environment-1')?.entries).toEqual({
        'browser~test~ts': normalize(browserFile),
      });
      expect(plan.entriesCache.get('web')?.entries).toEqual({
        'node~test~ts': normalize(nodeFile),
      });
      expect(plan.entriesCache.get('web-environment-2')?.entries).toEqual({
        'jsdom~test~ts': normalize(jsdomFile),
      });
    });
  });

  it('respects global reserved names across projects during watch refresh', async () => {
    await withTempDir('rstest-env-comment-', async (root) => {
      const webNodeFile = path.join(root, 'web-node.test.ts');
      const webJsdomFile = path.join(root, 'web-jsdom.test.ts');
      const webHappyFile = path.join(root, 'web-happy.test.ts');
      const siblingJsdomFile = path.join(root, 'sibling-jsdom.test.ts');
      const siblingNodeFile = path.join(root, 'sibling-node.test.ts');
      const browserFile = path.join(root, 'browser.test.ts');
      const dottedNodeFile = path.join(root, 'dotted-node.test.ts');
      const dottedJsdomFile = path.join(root, 'dotted-jsdom.test.ts');
      const sanitizedSiblingFile = path.join(root, 'sanitized-sibling.test.ts');

      writeFileSync(webNodeFile, '// web node\n');
      writeFileSync(webJsdomFile, '// @rstest-environment jsdom\n');
      // Only a jsdom override initially so `web-environment-1` has a dormant
      // source base name that sibling partitions must still reserve.
      writeFileSync(siblingJsdomFile, '// @rstest-environment jsdom\n');
      writeFileSync(browserFile, '// browser\n');
      writeFileSync(dottedNodeFile, '// dotted node\n');
      writeFileSync(sanitizedSiblingFile, '// sanitized sibling\n');

      const makeNodeProject = (
        name: string,
        environmentName: string,
        include: string[],
      ): InternalProjectContext => ({
        ...createProject(),
        name,
        environmentName,
        rootPath: root,
        normalizedConfig: {
          ...createProject().normalizedConfig,
          name,
          root,
          include,
          exclude: { patterns: [], override: false },
          includeSource: [],
        },
      });

      const webProject = makeNodeProject('web', 'web', ['web-*.test.ts']);
      const siblingProject = makeNodeProject(
        'web-environment-1',
        'web-environment-1',
        ['sibling-*.test.ts'],
      );
      const browserBase = makeNodeProject(
        'web-environment-2',
        'web-environment-2',
        ['browser.test.ts'],
      );
      const browserProject: InternalProjectContext = {
        ...browserBase,
        normalizedConfig: {
          ...browserBase.normalizedConfig,
          browser: {
            ...browserBase.normalizedConfig.browser,
            enabled: true,
          },
        },
      };
      const dottedProject = makeNodeProject('a.b', 'a_b', ['dotted-*.test.ts']);
      const sanitizedSibling = makeNodeProject(
        'a_b-environment-1',
        'a_b-environment-1',
        ['sanitized-sibling.test.ts'],
      );

      const context = {
        rootPath: root,
        projects: [
          browserProject,
          webProject,
          siblingProject,
          dottedProject,
          sanitizedSibling,
        ],
        normalizedConfig: {},
        fileFilters: undefined,
      } as unknown as InternalContext;
      const planState = createProjectPlanState({ context, isWatchMode: true });

      const initialPlan = await planState.resolveRunnableProjects();
      expect(
        initialPlan.nodeProjectsToRun.map((item) => item.environmentName),
      ).toEqual([
        'web-environment-3',
        'web',
        'web-environment-1-environment-1',
        'a_b',
        'a_b-environment-1',
      ]);

      // Add a new partition to `web`, reclaim the dormant base partition on
      // `web-environment-1`, and introduce a sanitized collision on `a.b`.
      writeFileSync(webHappyFile, '// @rstest-environment happy-dom\n');
      writeFileSync(siblingNodeFile, '// sibling node\n');
      writeFileSync(dottedJsdomFile, '// @rstest-environment jsdom\n');

      await planState.globTestSourceEntries('web');
      const refreshed = planState.getPlan();

      expect(
        refreshed.projects.map((item) => ({
          name: item.name,
          normalizedName: item.normalizedConfig.name,
          environmentName: item.environmentName,
        })),
      ).toEqual([
        {
          name: 'web-environment-2',
          normalizedName: 'web-environment-2',
          environmentName: 'web-environment-2',
        },
        {
          name: 'web-environment-4',
          normalizedName: 'web-environment-4',
          environmentName: 'web-environment-4',
        },
        {
          name: 'web-environment-3',
          normalizedName: 'web-environment-3',
          environmentName: 'web-environment-3',
        },
        { name: 'web', normalizedName: 'web', environmentName: 'web' },
        {
          name: 'web-environment-1-environment-1',
          normalizedName: 'web-environment-1-environment-1',
          environmentName: 'web-environment-1-environment-1',
        },
        {
          name: 'web-environment-1',
          normalizedName: 'web-environment-1',
          environmentName: 'web-environment-1',
        },
        {
          name: 'a.b-environment-2',
          normalizedName: 'a.b-environment-2',
          environmentName: 'a_b-environment-2',
        },
        { name: 'a.b', normalizedName: 'a.b', environmentName: 'a_b' },
        {
          name: 'a_b-environment-1',
          normalizedName: 'a_b-environment-1',
          environmentName: 'a_b-environment-1',
        },
      ]);
      expect(refreshed.entriesCache.get('web-environment-2')?.entries).toEqual({
        'browser~test~ts': normalize(browserFile),
      });
      expect(refreshed.entriesCache.get('web-environment-4')?.entries).toEqual({
        'web-happy~test~ts': normalize(webHappyFile),
      });
      expect(refreshed.entriesCache.get('web-environment-1')?.entries).toEqual({
        'sibling-node~test~ts': normalize(siblingNodeFile),
      });
      expect(refreshed.entriesCache.get('a_b-environment-2')?.entries).toEqual({
        'dotted-jsdom~test~ts': normalize(dottedJsdomFile),
      });
      expect(refreshed.entriesCache.get('a_b-environment-1')?.entries).toEqual({
        'sanitized-sibling~test~ts': normalize(sanitizedSiblingFile),
      });
    });
  });
});
