import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { basename, dirname, resolve } from 'pathe';
import { getTestPathKey } from './pathUtils';

const MAX_SYMLINK_DEPTH = 40;
const WINDOWS_DRIVE_ROOT_RE = /^[a-z]:\/$/i;

const isEnoent = (error: unknown): boolean =>
  error instanceof Error &&
  'code' in error &&
  (error as NodeJS.ErrnoException).code === 'ENOENT';

const stripTrailingSlash = (value: string): string =>
  value.length > 1 && value.endsWith('/') && !WINDOWS_DRIVE_ROOT_RE.test(value)
    ? value.slice(0, -1)
    : value;

const relativeWithinRoot = (
  candidatePath: string,
  rootPath: string,
): string | null => {
  const rootKey = stripTrailingSlash(getTestPathKey(rootPath));
  const candidateKey = stripTrailingSlash(getTestPathKey(candidatePath));
  if (candidateKey === rootKey) return null;
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`;
  return candidateKey.startsWith(prefix)
    ? candidateKey.slice(prefix.length)
    : null;
};

const hasGitSegment = (relativePath: string): boolean =>
  relativePath.split('/').some((segment) => segment.toLowerCase() === '.git');

const resolveCanonicalPath = async (
  targetPath: string,
  depth = 0,
): Promise<string> => {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error(`Too many symbolic links while resolving ${targetPath}`);
  }
  let current = resolve(targetPath);
  const trailing: string[] = [];

  while (true) {
    try {
      const real = await fs.realpath(current);
      return resolve(real, ...trailing.reverse());
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }

    // `realpath` throws ENOENT for dangling symlinks too; inspect `lstat` and
    // follow `readlink` so dangling links cannot escape root.
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        const target = resolve(
          await fs.realpath(dirname(current)),
          await fs.readlink(current),
        );
        return resolveCanonicalPath(
          resolve(target, ...trailing.reverse()),
          depth + 1,
        );
      }
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }

    const parent = dirname(current);
    if (parent === current || WINDOWS_DRIVE_ROOT_RE.test(current)) {
      return resolve(current, ...trailing.reverse());
    }
    trailing.push(basename(current));
    current = parent;
  }
};

export const assertPathWithinRoot = async (
  filepath: unknown,
  rootPath: string,
  operation: string,
): Promise<string> => {
  if (
    typeof filepath !== 'string' ||
    filepath.length === 0 ||
    filepath.includes('\0')
  ) {
    throw new Error(
      `${operation} requires a non-empty file path without null bytes.`,
    );
  }
  const resolvedRoot = resolve(rootPath);
  const resolvedTarget = resolve(resolvedRoot, filepath);
  const preCanonical = relativeWithinRoot(resolvedTarget, resolvedRoot);
  if (preCanonical !== null && hasGitSegment(preCanonical)) {
    throw new Error(`${operation} cannot access .git paths: ${filepath}`);
  }

  const [canonicalRoot, canonicalTarget] = await Promise.all([
    resolveCanonicalPath(resolvedRoot),
    resolveCanonicalPath(resolvedTarget),
  ]);
  const canonicalRelative = relativeWithinRoot(canonicalTarget, canonicalRoot);
  if (canonicalRelative === null) {
    throw new Error(`${operation} path is outside project root: ${filepath}`);
  }
  if (hasGitSegment(canonicalRelative)) {
    throw new Error(`${operation} cannot access .git paths: ${filepath}`);
  }
  return canonicalTarget;
};

export const createSessionToken = (): string =>
  randomBytes(24).toString('base64url');

export const isValidSessionToken = (
  expected: string | undefined,
  actual: unknown,
): boolean => {
  if (
    typeof expected !== 'string' ||
    expected.length === 0 ||
    typeof actual !== 'string' ||
    actual.length === 0
  ) {
    return false;
  }
  const expectedBytes = Buffer.from(expected, 'utf-8');
  const actualBytes = Buffer.from(actual, 'utf-8');
  return (
    expectedBytes.length === actualBytes.length &&
    timingSafeEqual(expectedBytes, actualBytes)
  );
};
