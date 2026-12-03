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

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('hostSecurity smoke', () => {
  it('enforces project root, .git, and symlink boundaries', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rstest-sec-'));
    tempDirs.push(base);
    const root = path.join(base, 'project');
    const outside = path.join(base, 'outside.txt');
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(outside, 'secret');
    await fs.symlink(outside, path.join(root, 'escape'));

    const allowed = await assertPathWithinRoot('tests/a.snap', root, 'save');
    expect(allowed).toBe(path.join(await fs.realpath(root), 'tests', 'a.snap'));

    for (const bad of [
      '',
      'a\0b',
      '../outside.txt',
      '../project-evil/a.txt',
      '.git/hooks/pre-commit',
      'escape',
    ]) {
      await expect(assertPathWithinRoot(bad, root, 'read')).rejects.toThrow();
    }
  });

  it('generates and validates session tokens', () => {
    const token = createSessionToken();
    expect(isValidSessionToken(token, token)).toBe(true);
    expect(isValidSessionToken(token, createSessionToken())).toBe(false);
    expect(isValidSessionToken(token, '')).toBe(false);
  });
});
