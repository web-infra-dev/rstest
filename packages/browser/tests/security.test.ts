import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it, onTestFinished, rstest } from '@rstest/core';
import { join } from 'pathe';
import {
  BrowserSecurityError,
  isPathStrictlyWithinRoot,
  resolveContainedPath,
} from '../src/pathContainment';
import { validateBrowserRpcRequest } from '../src/protocol';
import { loadSourceMapForSource } from '../src/sourceMap/sourceMapLoader';

const createTempWorkspace = async (): Promise<{
  workspaceDir: string;
  projectRoot: string;
  outsideDir: string;
}> => {
  const workspaceDir = await fs.mkdtemp(join(tmpdir(), 'rstest-browser-sec-'));
  const projectRoot = join(workspaceDir, 'project');
  const outsideDir = join(workspaceDir, 'outside');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  onTestFinished(async () => {
    await fs.rm(workspaceDir, { recursive: true, force: true });
  });
  return { workspaceDir, projectRoot, outsideDir };
};

const tryCreateSymlink = async (
  target: string,
  linkPath: string,
  type?: 'file' | 'dir' | 'junction',
): Promise<boolean> => {
  try {
    await fs.symlink(target, linkPath, type);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'EPERM') {
      return false;
    }
    throw error;
  }
};

describe('path containment boundary', () => {
  it('enforces strict containment including prefix siblings, root dir, and Windows drive semantics', () => {
    expect(isPathStrictlyWithinRoot('/repo/app/a.snap', '/repo/app')).toBe(
      true,
    );
    expect(isPathStrictlyWithinRoot('/repo/app', '/repo/app')).toBe(false);
    expect(isPathStrictlyWithinRoot('/repo/app-evil/a.snap', '/repo/app')).toBe(
      false,
    );
    expect(isPathStrictlyWithinRoot('/repo/secret.txt', '/repo/app')).toBe(
      false,
    );
    expect(
      isPathStrictlyWithinRoot('c:/repo/app/tests/a.snap', 'C:/Repo/App'),
    ).toBe(true);
    expect(isPathStrictlyWithinRoot('D:/secret.txt', 'C:/repo/app')).toBe(
      false,
    );
  });

  it('rejects path traversal, sibling prefix, null bytes, protected .git paths, and symlink escapes', async () => {
    const { workspaceDir, projectRoot, outsideDir } =
      await createTempWorkspace();
    const siblingPrefixDir = join(workspaceDir, 'project-evil');
    await fs.mkdir(siblingPrefixDir, { recursive: true });
    const outsideFile = join(outsideDir, 'secret.txt');
    await fs.writeFile(outsideFile, 'top-secret', 'utf-8');
    await fs.writeFile(join(siblingPrefixDir, 'secret.txt'), 'evil', 'utf-8');

    const insideFile = join(projectRoot, 'tests', 'example.snap');
    await fs.mkdir(join(projectRoot, 'tests'), { recursive: true });
    await fs.writeFile(insideFile, 'ok', 'utf-8');

    expect(
      await resolveContainedPath({
        filepath: 'tests/example.snap',
        baseRoot: projectRoot,
        operation: 'test',
      }),
    ).toBe(await fs.realpath(insideFile));
    expect(
      await resolveContainedPath({
        filepath: 'tests/__snapshots__/new.snap',
        baseRoot: projectRoot,
        operation: 'test',
      }),
    ).toContain('__snapshots__/new.snap');

    for (const badPath of [
      '../outside/secret.txt',
      outsideFile,
      join(siblingPrefixDir, 'secret.txt'),
      projectRoot,
      '',
      'tests/a\0b.snap',
    ]) {
      await expect(
        resolveContainedPath({
          filepath: badPath,
          baseRoot: projectRoot,
          operation: 'test',
        }),
      ).rejects.toThrow(BrowserSecurityError);
    }

    const linkedDir = join(projectRoot, 'linked-outside');
    const createdDirLink = await tryCreateSymlink(
      outsideDir,
      linkedDir,
      'junction',
    );
    expect(createdDirLink).toBe(true);
    await expect(
      resolveContainedPath({
        filepath: join(linkedDir, 'secret.txt'),
        baseRoot: projectRoot,
        operation: 'test',
      }),
    ).rejects.toThrow(/outside the allowed project root/);
    await expect(
      resolveContainedPath({
        filepath: join(linkedDir, 'nested', 'new-file.snap'),
        baseRoot: projectRoot,
        operation: 'test',
      }),
    ).rejects.toThrow(/outside the allowed project root/);

    const linkedFile = join(projectRoot, 'linked-secret.snap');
    if (await tryCreateSymlink(outsideFile, linkedFile, 'file')) {
      await expect(
        resolveContainedPath({
          filepath: linkedFile,
          baseRoot: projectRoot,
          operation: 'test',
        }),
      ).rejects.toThrow(/outside the allowed project root/);
    }

    const danglingOutsideTarget = join(outsideDir, 'must-not-be-created.snap');
    const danglingLink = join(projectRoot, 'dangling.snap');
    if (await tryCreateSymlink(danglingOutsideTarget, danglingLink, 'file')) {
      await expect(
        resolveContainedPath({
          filepath: danglingLink,
          baseRoot: projectRoot,
          operation: 'test',
        }),
      ).rejects.toThrow(/outside the allowed project root/);
    }

    await fs.mkdir(join(projectRoot, '.git', 'hooks'), { recursive: true });
    await fs.writeFile(join(projectRoot, '.git', 'config'), '[core]', 'utf-8');
    await fs.writeFile(join(projectRoot, '.gitignore'), 'dist\n', 'utf-8');
    await expect(
      resolveContainedPath({
        filepath: '.git/config',
        baseRoot: projectRoot,
        operation: 'test',
      }),
    ).rejects.toThrow(/protected \.git path/);
    const gitLink = join(projectRoot, 'git-alias');
    if (
      await tryCreateSymlink(join(projectRoot, '.git'), gitLink, 'junction')
    ) {
      await expect(
        resolveContainedPath({
          filepath: join(gitLink, 'config'),
          baseRoot: projectRoot,
          operation: 'test',
        }),
      ).rejects.toThrow(/protected \.git path/);
    }
    expect(
      await resolveContainedPath({
        filepath: '.gitignore',
        baseRoot: projectRoot,
        operation: 'test',
      }),
    ).toBe(await fs.realpath(join(projectRoot, '.gitignore')));

    const loopA = join(projectRoot, 'loop-a');
    const loopB = join(projectRoot, 'loop-b');
    if (
      (await tryCreateSymlink(loopB, loopA, 'file')) &&
      (await tryCreateSymlink(loopA, loopB, 'file'))
    ) {
      await expect(
        resolveContainedPath({
          filepath: loopA,
          baseRoot: projectRoot,
          operation: 'test',
        }),
      ).rejects.toThrow(/Too many symbolic links/);
    }
  });

  it('permits only exact host-discovered external files and blocks sibling or symlink-planted targets', async () => {
    const { projectRoot, outsideDir } = await createTempWorkspace();
    const externalTest = join(outsideDir, 'shared.test.ts');
    const siblingSecret = join(outsideDir, 'secret.txt');
    const externalSnapDir = join(outsideDir, '__snapshots__');
    const externalSnap = join(externalSnapDir, 'shared.test.ts.snap');
    await fs.mkdir(externalSnapDir, { recursive: true });
    await fs.writeFile(externalTest, 'export {};\n', 'utf-8');
    await fs.writeFile(siblingSecret, 'top-secret', 'utf-8');

    const canonicalExternalTest = await fs.realpath(externalTest);
    const canonicalSnapDir = await fs.realpath(externalSnapDir);
    const expectedExternalSnap = join(canonicalSnapDir, 'shared.test.ts.snap');
    const allowedExactFiles = [canonicalExternalTest, expectedExternalSnap];

    expect(
      await resolveContainedPath({
        filepath: externalTest,
        baseRoot: projectRoot,
        allowedRoots: [projectRoot],
        allowedExactFiles,
        operation: 'test',
      }),
    ).toBe(canonicalExternalTest);

    await expect(
      resolveContainedPath({
        filepath: siblingSecret,
        baseRoot: projectRoot,
        allowedRoots: [projectRoot],
        allowedExactFiles,
        operation: 'test',
      }),
    ).rejects.toThrow(/outside the allowed project root/);

    if (await tryCreateSymlink(siblingSecret, externalSnap, 'file')) {
      await expect(
        resolveContainedPath({
          filepath: externalSnap,
          baseRoot: projectRoot,
          allowedRoots: [projectRoot],
          allowedExactFiles,
          operation: 'test',
        }),
      ).rejects.toThrow(/outside the allowed project root/);
    }
  });

  it('evaluates lazy allowedExactFiles only when the target escapes allowedRoots', async () => {
    const { projectRoot, outsideDir } = await createTempWorkspace();
    const insideFile = join(projectRoot, 'tests', 'inside.test.ts');
    const externalFile = join(outsideDir, 'external.test.ts');
    await fs.mkdir(join(projectRoot, 'tests'), { recursive: true });
    await fs.writeFile(insideFile, 'export {};\n', 'utf-8');
    await fs.writeFile(externalFile, 'export {};\n', 'utf-8');
    const canonicalExternalFile = await fs.realpath(externalFile);

    let lazyCalls = 0;
    const lazyAllowedExactFiles = async (canonicalRoots: readonly string[]) => {
      lazyCalls += 1;
      expect(canonicalRoots).toEqual([await fs.realpath(projectRoot)]);
      return [canonicalExternalFile];
    };

    expect(
      await resolveContainedPath({
        filepath: insideFile,
        baseRoot: projectRoot,
        allowedRoots: [projectRoot],
        allowedExactFiles: lazyAllowedExactFiles,
        operation: 'test',
      }),
    ).toBe(await fs.realpath(insideFile));
    expect(lazyCalls).toBe(0);

    expect(
      await resolveContainedPath({
        filepath: externalFile,
        baseRoot: projectRoot,
        allowedRoots: [projectRoot],
        allowedExactFiles: lazyAllowedExactFiles,
        operation: 'test',
      }),
    ).toBe(canonicalExternalFile);
    expect(lazyCalls).toBe(1);
  });
});

describe('browser RPC and source map security boundaries', () => {
  it('strips untrusted snapshotUpdate overrides when validating browser RPC requests', () => {
    const validated = validateBrowserRpcRequest({
      id: 'screenshot-1',
      testPath: '/repo/tests/a.test.ts',
      projectName: 'default',
      kind: 'screenshot',
      locator: { steps: [] },
      method: 'toMatchScreenshot',
      args: ['hero', {}],
      snapshotUpdate: 'all',
    });
    expect('snapshotUpdate' in validated).toBe(false);
  });

  it('refuses to fetch cross-origin external sourceMappingURLs', async () => {
    const fetcher = rstest.fn(async () => new Response('{}'));
    const result = await loadSourceMapForSource({
      jsUrl: 'http://localhost:4000/static/js/app.js',
      source:
        'const x = 1;\n//# sourceMappingURL=http://169.254.169.254/latest/meta-data',
      fetcher,
    });
    expect(result).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
