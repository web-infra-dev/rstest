import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from '@rstest/core';
import {
  assertPathWithinRoot,
  createSessionToken,
  isValidSessionToken,
} from '../src/hostSecurity';

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rstest-host-security-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('assertPathWithinRoot', () => {
  it('allows existing and non-existing paths within project root', async () => {
    const base = await makeTempDir();
    const projectRoot = path.join(base, 'project');
    await fs.mkdir(path.join(projectRoot, 'tests'), { recursive: true });
    const existingFile = path.join(projectRoot, 'tests', 'sample.snap');
    await fs.writeFile(existingFile, 'snap');

    const resolvedExisting = await assertPathWithinRoot(
      'tests/sample.snap',
      projectRoot,
      'readSnapshotFile',
    );
    expect(resolvedExisting).toBe(await fs.realpath(existingFile));

    const resolvedNestedNew = await assertPathWithinRoot(
      'tests/__snapshots__/nested/new.snap',
      projectRoot,
      'saveSnapshotFile',
    );
    expect(resolvedNestedNew).toBe(
      path.join(
        await fs.realpath(projectRoot),
        'tests',
        '__snapshots__',
        'nested',
        'new.snap',
      ),
    );
  });

  it('rejects non-string, empty, and null-byte paths', async () => {
    const projectRoot = await makeTempDir();

    await expect(
      assertPathWithinRoot(123, projectRoot, 'readSnapshotFile'),
    ).rejects.toThrow(/non-empty file path/);
    await expect(
      assertPathWithinRoot('', projectRoot, 'readSnapshotFile'),
    ).rejects.toThrow(/non-empty file path/);
    await expect(
      assertPathWithinRoot('tests/a\0b.snap', projectRoot, 'readSnapshotFile'),
    ).rejects.toThrow(/non-empty file path/);
  });

  it('rejects parent traversal and sibling prefix directories', async () => {
    const base = await makeTempDir();
    const projectRoot = path.join(base, 'project');
    const siblingRoot = path.join(base, 'project-evil');
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(siblingRoot, { recursive: true });
    const siblingFile = path.join(siblingRoot, 'secret.txt');
    await fs.writeFile(siblingFile, 'secret');

    await expect(
      assertPathWithinRoot('../outside.txt', projectRoot, 'readSnapshotFile'),
    ).rejects.toThrow(/outside project root/);
    await expect(
      assertPathWithinRoot(
        '../project-evil/secret.txt',
        projectRoot,
        'readSnapshotFile',
      ),
    ).rejects.toThrow(/outside project root/);
    await expect(
      assertPathWithinRoot(siblingFile, projectRoot, 'readSnapshotFile'),
    ).rejects.toThrow(/outside project root/);
    await expect(
      assertPathWithinRoot('.', projectRoot, 'readSnapshotFile'),
    ).rejects.toThrow(/outside project root/);
    await expect(
      assertPathWithinRoot(projectRoot, projectRoot, 'readSnapshotFile'),
    ).rejects.toThrow(/outside project root/);
  });

  it('rejects .git segments across casing and symlinks pointing into .git', async () => {
    const base = await makeTempDir();
    const projectRoot = path.join(base, 'project');
    await fs.mkdir(path.join(projectRoot, '.git', 'hooks'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(projectRoot, '.git', 'hooks', 'pre-commit'),
      '#!/bin/sh\n',
    );
    await fs.symlink(
      path.join(projectRoot, '.git'),
      path.join(projectRoot, 'git-alias'),
    );

    await expect(
      assertPathWithinRoot(
        '.git/hooks/pre-commit',
        projectRoot,
        'saveSnapshotFile',
      ),
    ).rejects.toThrow(/cannot access \.git/);
    await expect(
      assertPathWithinRoot('sub/.GIT/config', projectRoot, 'saveSnapshotFile'),
    ).rejects.toThrow(/cannot access \.git/);
    await expect(
      assertPathWithinRoot(
        'git-alias/hooks/pre-commit',
        projectRoot,
        'saveSnapshotFile',
      ),
    ).rejects.toThrow(/cannot access \.git/);
  });

  it('rejects symlinks and dangling symlinks escaping project root', async () => {
    const base = await makeTempDir();
    const projectRoot = path.join(base, 'project');
    const outsideDir = path.join(base, 'outside');
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(outsideFile, 'top-secret');

    await fs.symlink(outsideFile, path.join(projectRoot, 'escape-file'));
    await fs.symlink(
      path.join(outsideDir, 'missing.txt'),
      path.join(projectRoot, 'dangling-file'),
    );
    await fs.symlink(
      path.join(outsideDir, 'missing-dir'),
      path.join(projectRoot, 'dangling-dir'),
    );

    await expect(
      assertPathWithinRoot('escape-file', projectRoot, 'readSnapshotFile'),
    ).rejects.toThrow(/outside project root/);
    await expect(
      assertPathWithinRoot('dangling-file', projectRoot, 'saveSnapshotFile'),
    ).rejects.toThrow(/outside project root/);
    await expect(
      assertPathWithinRoot(
        'dangling-dir/nested/pwn.snap',
        projectRoot,
        'saveSnapshotFile',
      ),
    ).rejects.toThrow(/outside project root/);
  });

  it('handles Windows drive letter casing consistently', async () => {
    const resolved = await assertPathWithinRoot(
      'c:/repo/tests/example.snap',
      'C:/repo',
      'readSnapshotFile',
    );
    expect(resolved.toLowerCase()).toBe('c:/repo/tests/example.snap');

    await expect(
      assertPathWithinRoot(
        'D:/repo/tests/example.snap',
        'C:/repo',
        'readSnapshotFile',
      ),
    ).rejects.toThrow(/outside project root/);
  });
});

describe('session token primitives', () => {
  it('generates 192-bit base64url tokens and validates in constant time', () => {
    const tokenA = createSessionToken();
    const tokenB = createSessionToken();

    expect(tokenA).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(tokenA).not.toBe(tokenB);
    expect(isValidSessionToken(tokenA, tokenA)).toBe(true);
    expect(isValidSessionToken(tokenA, tokenB)).toBe(false);
    expect(isValidSessionToken(tokenA, `${tokenA}x`)).toBe(false);
    expect(isValidSessionToken(tokenA, '')).toBe(false);
    expect(isValidSessionToken(undefined, tokenA)).toBe(false);
    expect(isValidSessionToken(tokenA, null)).toBe(false);
  });
});
