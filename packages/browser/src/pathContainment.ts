import fs from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from 'pathe';
import { getTestPathKey } from './pathUtils';

const MAX_SYMLINK_HOPS = 40;

export class BrowserSecurityError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 403) {
    super(message);
    this.name = 'BrowserSecurityError';
    this.statusCode = statusCode;
  }
}

const assertMissingPathError = (error: unknown, targetPath: string): void => {
  if (error instanceof BrowserSecurityError) {
    throw error;
  }
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'ELOOP') {
    throw new BrowserSecurityError(
      `Too many symbolic links while resolving path: ${targetPath}`,
    );
  }
  if (code !== 'ENOENT' && code !== 'ENOTDIR') {
    throw error;
  }
};

/**
 * Resolve `targetPath` to a canonical path even when the leaf (or intermediate
 * directories) does not yet exist, while following any symlink or dangling
 * symlink so callers cannot write through a dangling link outside the root.
 */
export const resolveCanonicalPath = async (
  targetPath: string,
): Promise<string> => {
  const joinTrailing = (base: string, trailing: readonly string[]): string =>
    trailing.length > 0
      ? normalize(join(base, ...[...trailing].reverse()))
      : normalize(base);

  let current = normalize(resolve(targetPath));
  let hops = 0;

  for (;;) {
    try {
      return normalize(await fs.realpath(current));
    } catch (error) {
      assertMissingPathError(error, targetPath);
    }

    let probe = current;
    const trailing: string[] = [];
    let followedSymlink = false;

    while (probe !== dirname(probe)) {
      try {
        const stat = await fs.lstat(probe);
        if (stat.isSymbolicLink()) {
          hops += 1;
          if (hops > MAX_SYMLINK_HOPS) {
            throw new BrowserSecurityError(
              `Too many symbolic links while resolving path: ${targetPath}`,
            );
          }
          const linkTarget = await fs.readlink(probe);
          const resolvedLink = isAbsolute(linkTarget)
            ? normalize(linkTarget)
            : resolve(dirname(probe), linkTarget);
          current = joinTrailing(resolvedLink, trailing);
          followedSymlink = true;
          break;
        }

        const realBase = normalize(await fs.realpath(probe));
        return joinTrailing(realBase, trailing);
      } catch (error) {
        assertMissingPathError(error, targetPath);
        trailing.push(basename(probe));
        probe = dirname(probe);
      }
    }

    if (!followedSymlink) {
      return joinTrailing(probe, trailing);
    }
  }
};

const relativeWithinRoot = (
  targetPath: string,
  rootPath: string,
): string | null => {
  const rootKey = getTestPathKey(rootPath).replace(/\/+$/, '') || '/';
  const rel = relative(rootKey, getTestPathKey(targetPath));
  return rel !== '' &&
    rel !== '..' &&
    !rel.startsWith('../') &&
    !isAbsolute(rel)
    ? rel
    : null;
};

export const isPathStrictlyWithinRoot = (
  targetPath: string,
  rootPath: string,
): boolean => relativeWithinRoot(targetPath, rootPath) !== null;

const hasGitPathSegment = (pathValue: string): boolean =>
  pathValue.split('/').some((segment) => segment.toLowerCase() === '.git');

export const resolveContainedPath = async ({
  filepath,
  baseRoot,
  allowedRoots,
  allowedExactFiles,
  operation,
}: {
  filepath: unknown;
  baseRoot: string;
  allowedRoots?: readonly string[];
  allowedExactFiles?:
    | readonly string[]
    | ((
        canonicalRoots: readonly string[],
      ) => Promise<readonly string[]> | readonly string[]);
  operation: string;
}): Promise<string> => {
  if (typeof filepath !== 'string' || filepath.length === 0) {
    throw new BrowserSecurityError(
      `Invalid path for ${operation}: expected a non-empty string.`,
      400,
    );
  }
  if (filepath.includes('\0')) {
    throw new BrowserSecurityError(
      `Invalid path for ${operation}: null bytes are not allowed.`,
      400,
    );
  }

  const candidate = isAbsolute(filepath)
    ? normalize(filepath)
    : resolve(baseRoot, filepath);

  const rootsToCheck =
    allowedRoots && allowedRoots.length > 0 ? allowedRoots : [baseRoot];

  const [canonicalTarget, ...canonicalRoots] = await Promise.all([
    resolveCanonicalPath(candidate),
    ...rootsToCheck.map((root) => resolveCanonicalPath(root)),
  ]);

  let matchedRel: string | null = null;
  for (const root of canonicalRoots) {
    matchedRel = relativeWithinRoot(canonicalTarget, root);
    if (matchedRel !== null) {
      break;
    }
  }
  if (matchedRel !== null) {
    if (hasGitPathSegment(matchedRel)) {
      throw new BrowserSecurityError(
        `Access denied for ${operation}: path "${filepath}" targets a protected .git path.`,
      );
    }
  } else {
    const resolvedAllowedExactFiles =
      typeof allowedExactFiles === 'function'
        ? await allowedExactFiles(canonicalRoots)
        : allowedExactFiles;
    const targetKey = getTestPathKey(canonicalTarget);
    const matchesAllowedExactFile =
      resolvedAllowedExactFiles?.some(
        (allowedFile) => getTestPathKey(allowedFile) === targetKey,
      ) ?? false;
    if (!matchesAllowedExactFile || hasGitPathSegment(targetKey)) {
      throw new BrowserSecurityError(
        `Access denied for ${operation}: path "${filepath}" resolves outside the allowed project root.`,
      );
    }
  }

  return canonicalTarget;
};
