import { normalize } from 'pathe';

export const WINDOWS_DRIVE_ROOT_RE: RegExp = /^[a-z]:\/$/i;

/**
 * Normalize a test path for equality checks while preserving its display form.
 * Windows paths are case-insensitive even when these helpers are exercised on
 * a case-sensitive host during tests.
 */
export const getTestPathKey = (testPath: string): string => {
  const normalized = normalize(testPath);
  return /^[a-z]:\//i.test(normalized) || normalized.startsWith('//')
    ? normalized.toLowerCase()
    : normalized;
};

export const stripTrailingSlash = (value: string): string =>
  value.length > 1 && value.endsWith('/') && !WINDOWS_DRIVE_ROOT_RE.test(value)
    ? value.slice(0, -1)
    : value;

/**
 * Derive the manifest context key for a test file: `./<path-relative-to-project-root>`
 * with forward slashes, or the normalized absolute path when outside `projectRoot`.
 */
export const toContextKey = (filePath: string, projectRoot: string): string => {
  const posixPath = normalize(filePath);
  const projectRootPosix = normalize(projectRoot);
  // Only strip the root at a path boundary: a bare `startsWith` would mangle a
  // sibling like `/repo/pkg-extra/a.test.ts` under root `/repo/pkg`.
  const withinRoot =
    posixPath === projectRootPosix ||
    posixPath.startsWith(`${projectRootPosix}/`);
  if (!withinRoot) {
    // Test file outside the project root: keep the absolute path as the key so
    // the runtime `toAbsolutePath` can round-trip it instead of re-rooting.
    return posixPath;
  }
  const rel = posixPath.slice(projectRootPosix.length);
  return rel.startsWith('/') ? `.${rel}` : `./${rel}`;
};
