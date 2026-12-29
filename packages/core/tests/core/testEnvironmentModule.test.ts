import { withTempDir } from '../helpers/tempDir';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, rs } from '@rstest/core';
import type {
  InternalProjectContext,
  TestEnvironmentPrebundle,
} from '../../src/types';
import * as actualEnvDependencies from '../../src/core/environment/envDependencies' with {
  rstest: 'importActual',
};
import {
  buildTestEnvironmentModule,
  prepareTestEnvironmentModules,
} from '../../src/core/environment/testEnvironmentModule';
import { createDeferred, logger } from '../../src/utils';

let omitCoreResolutionRoot = false;
rs.mock('../../src/core/environment/envDependencies', () => ({
  ...actualEnvDependencies,
  getTestEnvironmentResolutionRoots: (projectRoot: string, root: string) =>
    omitCoreResolutionRoot
      ? Array.from(new Set([projectRoot, root]))
      : actualEnvDependencies.getTestEnvironmentResolutionRoots(
          projectRoot,
          root,
        ),
}));

// The prebundle child entry only exists in the built package; build in-process
// so these tests keep exercising the source.
const prepare = (
  options: Parameters<typeof prepareTestEnvironmentModules>[0],
) =>
  prepareTestEnvironmentModules({
    buildModule: buildTestEnvironmentModule,
    ...options,
  });

const createProject = (
  rootPath: string,
  {
    environmentName = 'jsdom',
    outputModule = true,
    prebundle,
  }: {
    environmentName?: string;
    outputModule?: boolean;
    prebundle?: TestEnvironmentPrebundle;
  } = {},
): InternalProjectContext => {
  return {
    rootPath,
    environmentName,
    outputModule,
    normalizedConfig: {
      testEnvironment: {
        name: environmentName,
        ...(prebundle === undefined ? {} : { prebundle }),
      },
    },
  } as InternalProjectContext;
};

const createPackage = (
  root: string,
  source: string,
  {
    name = 'jsdom',
    packageExports,
    type = 'module',
    version = '30.0.1',
  }: {
    name?: string;
    packageExports?: Record<string, string>;
    type?: 'commonjs' | 'module';
    version?: string;
  } = {},
): string => {
  const packageRoot = path.join(root, 'node_modules', name);
  const isJSDOM = name === 'jsdom';
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const hasGeneratedIdlLayout =
    isJSDOM && (major > 30 || (major === 30 && minor >= 1));
  const entryPath = path.join(
    packageRoot,
    isJSDOM ? 'lib' : '',
    isJSDOM ? 'api.js' : 'index.js',
  );
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({
      name,
      type,
      version,
      main: `./${path.relative(packageRoot, entryPath)}`,
      ...(packageExports ? { exports: packageExports } : {}),
    }),
  );
  fs.mkdirSync(path.dirname(entryPath), { recursive: true });
  fs.writeFileSync(entryPath, source);
  if (isJSDOM && major >= 29) {
    const blobPath = path.join(
      packageRoot,
      'lib',
      ...(hasGeneratedIdlLayout
        ? ['generated', 'idl']
        : ['jsdom', 'living', 'generated']),
      'Blob.js',
    );
    fs.mkdirSync(path.dirname(blobPath), { recursive: true });
    fs.writeFileSync(
      blobPath,
      type === 'commonjs'
        ? 'exports.convert = (_globalObject, wrapper) => wrapper;'
        : 'export const convert = (_globalObject, wrapper) => wrapper;',
    );
  }
  return fs.realpathSync(entryPath);
};

describe('prepareTestEnvironmentModules', () => {
  it('automatically creates a bundle for a supported project-resolved environment dependency', async () => {
    await withTempDir('rstest-env-bundle-', async (root) => {
      const projectRoot = path.join(root, 'project');
      fs.mkdirSync(projectRoot);
      createPackage(root, 'export class JSDOM {}');
      const canvasPath = createPackage(
        projectRoot,
        'exports.token = "canvas";',
        {
          name: '@napi-rs/canvas',
          type: 'commonjs',
        },
      );
      const projectJsdomPath = createPackage(
        projectRoot,
        `
const canvas = require('@napi-rs/canvas');
exports.JSDOM = class JSDOM {};
exports.canvasToken = canvas.token;
`,
        { type: 'commonjs', version: '31.0.0' },
      );

      const result = await prepare({
        projects: [createProject(projectRoot, { prebundle: 'auto' })],
        rootPath: root,
      });

      try {
        const moduleReference = result.modules.get('jsdom');
        expect(moduleReference).toMatchObject({
          name: 'jsdom',
          packageName: 'jsdom',
          resolvedPath: projectJsdomPath,
        });
        expect(moduleReference?.probeJsdom).toBeUndefined();
        expect(moduleReference?.bundlePath).toBeTruthy();
        if (!moduleReference?.bundlePath) {
          throw new Error('Expected jsdom to be bundled.');
        }
        expect(moduleReference.bundlePath).toBe(
          fs.realpathSync(moduleReference.bundlePath),
        );
        expect(fs.existsSync(moduleReference.bundlePath)).toBe(true);

        const bundled = await import(
          pathToFileURL(moduleReference.bundlePath).href
        );
        expect(typeof bundled.JSDOM).toBe('function');
        expect(bundled.canvasToken).toBe('canvas');
        expect(fs.readFileSync(moduleReference.bundlePath, 'utf8')).toContain(
          canvasPath,
        );
        expect(moduleReference.bundlePath.split(path.sep)).toContain(
          'node_modules',
        );
      } finally {
        const bundlePath = result.modules.get('jsdom')?.bundlePath;
        await result.cleanup();
        expect(bundlePath && fs.existsSync(bundlePath)).toBe(false);
      }
    });
  });

  it('does not inherit project tsconfig paths for the prebundle', async () => {
    await withTempDir('rstest-env-tsconfig-paths-', async (root) => {
      fs.writeFileSync(
        path.join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: {
              'environment-alias': ['./aliased.js'],
            },
          },
        }),
      );
      fs.writeFileSync(
        path.join(root, 'aliased.js'),
        'export const token = "tsconfig";',
      );
      createPackage(root, 'export const token = "node_modules";', {
        name: 'environment-alias',
      });
      createPackage(
        root,
        `
import { token } from 'environment-alias';
export class JSDOM {}
export const aliasToken = token;
`,
      );

      const result = await prepare({
        projects: [createProject(root, { prebundle: true })],
        rootPath: root,
      });

      try {
        const bundlePath = result.modules.get('jsdom')?.bundlePath;
        expect(bundlePath).toBeTruthy();
        if (!bundlePath) {
          throw new Error('Expected jsdom to be bundled.');
        }
        const bundled = await import(pathToFileURL(bundlePath).href);
        expect(bundled.aliasToken).toBe('node_modules');
      } finally {
        await result.cleanup();
      }
    });
  });

  it('preserves the worker NODE_ENV at prebundle runtime', async () => {
    await withTempDir('rstest-env-node-env-', async (root) => {
      createPackage(
        root,
        `
export class JSDOM {}
export const readNodeEnv = () => process.env.NODE_ENV;
`,
      );

      const result = await prepare({
        projects: [createProject(root, { prebundle: true })],
        rootPath: root,
      });
      const previousNodeEnv = process.env.NODE_ENV;

      try {
        const bundlePath = result.modules.get('jsdom')?.bundlePath;
        expect(bundlePath).toBeTruthy();
        if (!bundlePath) {
          throw new Error('Expected jsdom to be bundled.');
        }
        const bundled = await import(pathToFileURL(bundlePath).href);
        process.env.NODE_ENV = 'rstest-runtime-probe';
        expect(bundled.readNodeEnv()).toBe('rstest-runtime-probe');
      } finally {
        if (previousNodeEnv === undefined) {
          delete process.env.NODE_ENV;
        } else {
          process.env.NODE_ENV = previousNodeEnv;
        }
        await result.cleanup();
      }
    });
  });

  it('preserves bare Node builtins in non-literal dynamic imports', async () => {
    await withTempDir('rstest-env-dynamic-builtin-', async (root) => {
      createPackage(
        root,
        `
export class JSDOM {}
export const loadModule = (specifier) => import(specifier);
`,
      );

      const result = await prepare({
        projects: [createProject(root, { prebundle: true })],
        rootPath: root,
      });

      try {
        const bundlePath = result.modules.get('jsdom')?.bundlePath;
        expect(bundlePath).toBeTruthy();
        if (!bundlePath) {
          throw new Error('Expected jsdom to be bundled.');
        }
        const bundled = await import(pathToFileURL(bundlePath).href);
        const nodeFs = await bundled.loadModule('fs');
        expect(typeof nodeFs.readFile).toBe('function');
      } finally {
        await result.cleanup();
      }
    });
  });

  it('reads the version from the resolved environment package', async () => {
    await withTempDir('rstest-env-resolved-version-', async (root) => {
      const projectRoot = path.join(root, 'project');
      fs.mkdirSync(projectRoot);
      createPackage(root, 'export class Window {}', {
        name: 'happy-dom',
        version: '20.11.1',
      });
      const projectHappyDomPath = createPackage(
        projectRoot,
        'export class Window {}',
        {
          name: 'happy-dom',
          packageExports: { '.': './index.js' },
          version: '22.0.0',
        },
      );

      const result = await prepare({
        projects: [
          createProject(projectRoot, {
            environmentName: 'happy-dom',
            prebundle: 'auto',
          }),
        ],
        rootPath: root,
      });

      try {
        expect(result.modules.get('happy-dom')).toMatchObject({
          resolvedPath: projectHappyDomPath,
        });
        expect(result.modules.get('happy-dom')?.bundlePath).toBeUndefined();
      } finally {
        await result.cleanup();
      }
    });
  });

  it('emits ESM native externals as file URLs', async () => {
    await withTempDir('rstest-env-esm-external-', async (root) => {
      const projectRoot = path.join(root, 'project');
      fs.mkdirSync(projectRoot);
      const canvasPath = createPackage(
        projectRoot,
        'exports.token = "canvas";',
        {
          name: 'canvas',
          type: 'commonjs',
        },
      );
      createPackage(
        projectRoot,
        `
import canvas from 'canvas';
export class JSDOM {}
export const canvasToken = canvas.token;
`,
      );

      const result = await prepare({
        projects: [createProject(projectRoot, { prebundle: true })],
        rootPath: root,
      });

      try {
        const bundlePath = result.modules.get('jsdom')?.bundlePath;
        expect(bundlePath).toBeTruthy();
        if (!bundlePath) {
          throw new Error('Expected jsdom to be bundled.');
        }
        const bundled = await import(pathToFileURL(bundlePath).href);
        expect(bundled.canvasToken).toBe('canvas');
        expect(fs.readFileSync(bundlePath, 'utf8')).toContain(
          pathToFileURL(canvasPath).href,
        );
      } finally {
        await result.cleanup();
      }
    });
  });

  // cspell:word pnpapi
  it('keeps Yarn PnP runtime access external', async () => {
    await withTempDir('rstest-env-pnpapi-external-', async (root) => {
      createPackage(
        root,
        `
require('pnpapi');
exports.JSDOM = class JSDOM {};
`,
        { type: 'commonjs' },
      );

      const result = await prepare({
        projects: [createProject(root, { prebundle: true })],
        rootPath: root,
      });

      try {
        expect(result.modules.get('jsdom')?.bundlePath).toBeTruthy();
      } finally {
        await result.cleanup();
      }
    });
  });

  it('keeps a missing optional canvas dependency external', async () => {
    await withTempDir('rstest-env-optional-canvas-', async (root) => {
      createPackage(
        root,
        `
let canvasInstalled = false;
try {
  require.resolve('canvas');
  canvasInstalled = true;
} catch {}
if (canvasInstalled) {
  require('canvas');
}
exports.JSDOM = class JSDOM {};
exports.canvasInstalled = canvasInstalled;
`,
        { type: 'commonjs', version: '15.2.0' },
      );

      const result = await prepare({
        projects: [createProject(root, { prebundle: 'auto' })],
        rootPath: root,
      });

      try {
        const moduleReference = result.modules.get('jsdom');
        expect(moduleReference?.bundlePath).toBeTruthy();
        if (!moduleReference?.bundlePath) {
          throw new Error('Expected jsdom to be bundled.');
        }

        const bundled = await import(
          pathToFileURL(moduleReference.bundlePath).href
        );
        expect(typeof bundled.JSDOM).toBe('function');
        expect(bundled.canvasInstalled).toBe(false);
      } finally {
        await result.cleanup();
      }
    });
  });

  it.each(['14.1.0', '31.3.1-rc.0', '31.4.0', '31.10.0', '32.0.0'])(
    'keeps unsupported jsdom %s on the native dependency path',
    async (version) => {
      await withTempDir('rstest-env-unsupported-version-', async (root) => {
        createPackage(root, 'export class JSDOM {}', { version });

        const result = await prepare({
          projects: [createProject(root, { prebundle: 'auto' })],
          rootPath: root,
        });

        try {
          const moduleReference = result.modules.get('jsdom');
          expect(moduleReference?.resolvedPath).toBeTruthy();
          expect(moduleReference?.bundlePath).toBeUndefined();
        } finally {
          await result.cleanup();
        }
      });
    },
  );

  it.each(['27.4.0', '28.1.0'])(
    'keeps jsdom %s on the native path because bundling can change its optional cssstyle resolution',
    async (version) => {
      await withTempDir('rstest-env-cssstyle-resolution-', async (root) => {
        createPackage(root, 'export class JSDOM {}', { version });

        const result = await prepare({
          projects: [createProject(root, { prebundle: 'auto' })],
          rootPath: root,
        });

        try {
          expect(result.modules.get('jsdom')?.resolvedPath).toBeTruthy();
          expect(result.modules.get('jsdom')?.bundlePath).toBeUndefined();
        } finally {
          await result.cleanup();
        }
      });
    },
  );

  it('keeps unsupported happy-dom versions on the native dependency path', async () => {
    await withTempDir('rstest-env-unsupported-happy-dom-', async (root) => {
      createPackage(root, 'export class Window {}', {
        name: 'happy-dom',
        version: '22.0.0',
      });

      const result = await prepare({
        projects: [
          createProject(root, {
            environmentName: 'happy-dom',
            prebundle: 'auto',
          }),
        ],
        rootPath: root,
      });

      try {
        const moduleReference = result.modules.get('happy-dom');
        expect(moduleReference?.resolvedPath).toBeTruthy();
        expect(moduleReference?.bundlePath).toBeUndefined();
      } finally {
        await result.cleanup();
      }
    });
  });

  it.for(['20.11.1', '21.0.0'])(
    'automatically creates a bundle for supported happy-dom %s',
    async (version) => {
      await withTempDir('rstest-env-supported-happy-dom-', async (root) => {
        createPackage(root, 'export class Window {}', {
          name: 'happy-dom',
          version,
        });

        const result = await prepare({
          projects: [
            createProject(root, {
              environmentName: 'happy-dom',
              prebundle: 'auto',
            }),
          ],
          rootPath: root,
        });

        try {
          const moduleReference = result.modules.get('happy-dom');
          expect(moduleReference?.bundlePath).toBeTruthy();
          if (!moduleReference?.bundlePath) {
            throw new Error('Expected happy-dom to be bundled.');
          }
          const bundled = await import(
            pathToFileURL(moduleReference.bundlePath).href
          );
          expect(typeof bundled.Window).toBe('function');
        } finally {
          await result.cleanup();
        }
      });
    },
  );

  it('forces the happy-dom prebundle outside the automatic version matrix', async () => {
    await withTempDir('rstest-env-force-happy-dom-', async (root) => {
      createPackage(root, 'export class Window {}', {
        name: 'happy-dom',
        version: '22.0.0',
      });

      const result = await prepare({
        projects: [
          createProject(root, {
            environmentName: 'happy-dom',
            prebundle: true,
          }),
        ],
        rootPath: root,
      });

      try {
        const moduleReference = result.modules.get('happy-dom');
        expect(moduleReference?.bundlePath).toBeTruthy();
        if (!moduleReference?.bundlePath) {
          throw new Error('Expected happy-dom to be bundled.');
        }
        const bundled = await import(
          pathToFileURL(moduleReference.bundlePath).href
        );
        expect(typeof bundled.Window).toBe('function');
      } finally {
        await result.cleanup();
      }
    });
  });

  it('creates the prebundle independently of the test output module format', async () => {
    await withTempDir('rstest-env-cjs-', async (root) => {
      createPackage(root, 'export class JSDOM {}', { version: '31.3.1' });

      const result = await prepare({
        projects: [
          createProject(root, { outputModule: false, prebundle: true }),
        ],
        rootPath: root,
      });

      try {
        const moduleReference = result.modules.get('jsdom');
        expect(moduleReference?.resolvedPath).toBeTruthy();
        expect(moduleReference?.probeJsdom).toBeUndefined();
        expect(moduleReference?.bundlePath).toBeTruthy();
        if (!moduleReference?.bundlePath) {
          throw new Error('Expected jsdom to be bundled.');
        }
        const bundled = await import(
          pathToFileURL(moduleReference.bundlePath).href
        );
        expect(typeof bundled.JSDOM).toBe('function');
      } finally {
        await result.cleanup();
      }
    });
  });

  it('does not prebundle when prebundle is false', async () => {
    await withTempDir('rstest-env-native-', async (root) => {
      createPackage(root, 'export class JSDOM {}');

      const result = await prepare({
        projects: [createProject(root, { prebundle: false })],
        rootPath: root,
      });

      try {
        expect(result.modules.get('jsdom')).toMatchObject({
          name: 'jsdom',
        });
        expect(result.modules.get('jsdom')?.bundlePath).toBeUndefined();
      } finally {
        await result.cleanup();
      }
    });
  });

  it('uses automatic prebundle by default', async () => {
    await withTempDir('rstest-env-default-auto-', async (root) => {
      createPackage(root, 'export class JSDOM {}');

      const result = await prepare({
        projects: [createProject(root)],
        rootPath: root,
      });

      try {
        expect(result.modules.get('jsdom')).toMatchObject({
          name: 'jsdom',
        });
        expect(result.modules.get('jsdom')?.bundlePath).toBeTruthy();
      } finally {
        await result.cleanup();
      }
    });
  });

  it('falls back to the native entry when the prebundle build fails', async () => {
    await withTempDir('rstest-env-build-fallback-', async (root) => {
      const warn = rs.spyOn(logger, 'warn').mockImplementation(() => {});
      const resolvedPath = createPackage(
        root,
        `import './missing-dependency.js';
export class JSDOM {}`,
      );

      try {
        const result = await prepare({
          projects: [
            createProject(root, { prebundle: true }),
            createProject(root, { prebundle: true }),
          ],
          rootPath: root,
        });

        try {
          expect(result.modules.get('jsdom')).toEqual({
            name: 'jsdom',
            packageName: 'jsdom',
            resolvedPath,
            bundlePath: undefined,
          });
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(
              'Failed to load the test environment prebundle for "jsdom"',
            ),
          );
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('Error: Rspack build failed.'),
          );
        } finally {
          await result.cleanup();
        }
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('falls back to the native entry when the prebundle process crashes', async () => {
    await withTempDir('rstest-env-crash-fallback-', async (root) => {
      const warn = rs.spyOn(logger, 'warn').mockImplementation(() => {});
      createPackage(root, 'export class JSDOM {}');

      try {
        const result = await prepare({
          projects: [createProject(root, { prebundle: true })],
          rootPath: root,
          buildModule: async () => {
            throw new Error('The prebundle process exited with SIGSEGV.');
          },
        });

        try {
          expect(result.modules.get('jsdom')?.bundlePath).toBeUndefined();
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(
              'The prebundle process exited with SIGSEGV.',
            ),
          );
        } finally {
          await result.cleanup();
        }
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('stops an in-flight prebundle process on cleanup without a fallback warning', async () => {
    await withTempDir('rstest-env-cleanup-child-', async (root) => {
      const warn = rs.spyOn(logger, 'warn').mockImplementation(() => {});
      createPackage(root, 'export class JSDOM {}');

      try {
        const result = await prepare({
          projects: [],
          rootPath: root,
          buildModule: (_options, signal) =>
            new Promise((_resolve, reject) => {
              const stop = () => reject(signal.reason);
              if (signal.aborted) stop();
              else signal.addEventListener('abort', stop, { once: true });
            }),
        });
        const updating = result.update([
          createProject(root, { prebundle: true }),
        ]);
        await result.cleanup();
        await updating;
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('forces the prebundle outside the automatic version matrix', async () => {
    await withTempDir('rstest-env-force-', async (root) => {
      createPackage(root, 'export class JSDOM {}', { version: '31.4.0' });

      const result = await prepare({
        projects: [createProject(root, { prebundle: true })],
        rootPath: root,
      });

      try {
        expect(result.modules.get('jsdom')?.probeJsdom).toBe(true);
        expect(result.modules.get('jsdom')?.bundlePath).toBeTruthy();
      } finally {
        await result.cleanup();
      }
    });
  });

  it('updates the live module map when a synthetic environment is reused', async () => {
    await withTempDir('rstest-env-live-update-', async (root) => {
      createPackage(root, 'export class JSDOM {}');
      createPackage(root, 'export class Window {}', {
        name: 'happy-dom',
        version: '20.11.1',
      });
      const environmentName = 'default-environment-1';
      const result = await prepare({
        projects: [
          createProject(root, {
            environmentName: 'jsdom',
            prebundle: true,
          }),
        ].map((project) => ({ ...project, environmentName })),
        rootPath: root,
      });
      const liveModules = result.modules;

      try {
        expect(liveModules.get(environmentName)?.name).toBe('jsdom');

        await result.update(
          [
            createProject(root, {
              environmentName: 'happy-dom',
              prebundle: true,
            }),
          ].map((project) => ({ ...project, environmentName })),
        );

        expect(result.modules).toBe(liveModules);
        expect(liveModules.get(environmentName)).toMatchObject({
          name: 'happy-dom',
          packageName: 'happy-dom',
        });
        expect(liveModules.get(environmentName)?.bundlePath).toBeTruthy();
      } finally {
        await result.cleanup();
      }
    });
  });

  it('releases pure-Node projects immediately via readyFor while a DOM prebundle is still building', async () => {
    await withTempDir('rstest-env-ready-for-', async (root) => {
      createPackage(root, 'export class JSDOM {}');
      const gate = createDeferred<string>();
      const buildStarted = createDeferred<void>();

      const nodeProject = {
        ...createProject(root, { environmentName: 'node' }),
        environmentName: 'node-proj',
      };
      const domProject = {
        ...createProject(root, { environmentName: 'jsdom', prebundle: true }),
        environmentName: 'dom-proj',
      };

      const result = await prepare({
        projects: [nodeProject, domProject],
        rootPath: root,
        awaitReady: false,
        buildModule: async () => {
          buildStarted.resolve();
          return gate.promise;
        },
      });

      try {
        await buildStarted.promise;
        // Pure-Node projects do not wait for sibling DOM prebundle builds.
        await expect(result.readyFor('node-proj')).resolves.toBeUndefined();

        let domResolved = false;
        const domReady = result.readyFor('dom-proj').then((ref) => {
          domResolved = true;
          return ref;
        });
        await Promise.resolve();
        expect(domResolved).toBe(false);

        const fakeBundlePath = path.join(root, 'fake-jsdom.mjs');
        gate.resolve(fakeBundlePath);

        await expect(domReady).resolves.toMatchObject({
          name: 'jsdom',
          bundlePath: fakeBundlePath,
        });
        await expect(result.readyAll()).resolves.toBeUndefined();
      } finally {
        await result.cleanup();
      }
    });
  });

  it('fails upfront on a missing DOM package before starting any prebundle build', async () => {
    await withTempDir('rstest-env-upfront-missing-', async (root) => {
      createPackage(root, 'export class JSDOM {}');
      const buildModule = rs.fn(async () => path.join(root, 'unused.mjs'));

      const jsdomProject = {
        ...createProject(root, { environmentName: 'jsdom', prebundle: true }),
        environmentName: 'dom-ok',
      };
      const missingHappyDomProject = {
        ...createProject(root, {
          environmentName: 'happy-dom',
          prebundle: true,
        }),
        environmentName: 'dom-missing',
      };

      omitCoreResolutionRoot = true;
      try {
        await expect(
          prepare({
            projects: [jsdomProject, missingHappyDomProject],
            rootPath: root,
            awaitReady: false,
            buildModule,
          }),
        ).rejects.toThrow(/happy-dom/);

        expect(buildModule).not.toHaveBeenCalled();
      } finally {
        omitCoreResolutionRoot = false;
      }
    });
  });

  it('skips queued prebundle builds after abort and waits for the running build to exit during cleanup', async () => {
    await withTempDir('rstest-env-abort-queue-', async (root) => {
      const warn = rs.spyOn(logger, 'warn').mockImplementation(() => {});
      createPackage(root, 'export class JSDOM {}');
      createPackage(root, 'export class Window {}', {
        name: 'happy-dom',
        version: '20.11.1',
      });

      const controller = new AbortController();
      const firstStarted = createDeferred<void>();
      const firstExitGate = createDeferred<void>();
      const startedPackages: string[] = [];
      let capturedTempRoot: string | undefined;

      try {
        const result = await prepare({
          projects: [
            {
              ...createProject(root, {
                environmentName: 'jsdom',
                prebundle: true,
              }),
              environmentName: 'proj-jsdom',
            },
            {
              ...createProject(root, {
                environmentName: 'happy-dom',
                prebundle: true,
              }),
              environmentName: 'proj-happy',
            },
          ],
          rootPath: root,
          awaitReady: false,
          signal: controller.signal,
          buildModule: (options, signal) => {
            startedPackages.push(options.reference.packageName);
            capturedTempRoot = options.tempRoot;
            firstStarted.resolve();
            return new Promise((_resolve, reject) => {
              const finish = () => {
                void firstExitGate.promise.then(() =>
                  reject(signal.reason ?? new Error('aborted')),
                );
              };
              if (signal.aborted) finish();
              else signal.addEventListener('abort', finish, { once: true });
            });
          },
        });

        await firstStarted.promise;
        expect(startedPackages).toEqual(['jsdom']);

        controller.abort();
        let cleaned = false;
        const cleaning = result.cleanup().then(() => {
          cleaned = true;
        });
        await Promise.resolve();
        expect(cleaned).toBe(false);

        firstExitGate.resolve();
        await cleaning;

        expect(cleaned).toBe(true);
        expect(startedPackages).toEqual(['jsdom']);
        expect(warn).not.toHaveBeenCalled();
        expect(capturedTempRoot && fs.existsSync(capturedTempRoot)).toBe(false);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('preserves the previous live module map when a watch update fails dependency resolution', async () => {
    await withTempDir('rstest-env-update-failure-', async (root) => {
      createPackage(root, 'export class JSDOM {}');
      const environmentName = 'app';
      const initialProject = {
        ...createProject(root, { environmentName: 'jsdom', prebundle: true }),
        environmentName,
      };
      const result = await prepare({
        projects: [initialProject],
        rootPath: root,
      });

      try {
        const previousRef = result.modules.get(environmentName);
        expect(previousRef?.name).toBe('jsdom');
        expect(previousRef?.bundlePath).toBeTruthy();

        const missingHappyDom = {
          ...createProject(root, {
            environmentName: 'happy-dom',
            prebundle: true,
          }),
          environmentName: 'other',
        };

        omitCoreResolutionRoot = true;
        try {
          await expect(
            result.update([initialProject, missingHappyDom]),
          ).rejects.toThrow(/happy-dom/);
        } finally {
          omitCoreResolutionRoot = false;
        }

        expect(result.modules.get(environmentName)).toBe(previousRef);
        await expect(result.readyFor(environmentName)).resolves.toBe(
          previousRef,
        );
      } finally {
        await result.cleanup();
      }
    });
  });
});
