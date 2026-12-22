import type { ContainerWindow } from './constants';

export const toRelativePath = (file: string, rootPath?: string): string => {
  if (!rootPath) return file;
  const normalizedRoot = rootPath.endsWith('/')
    ? rootPath.slice(0, -1)
    : rootPath;
  if (file.startsWith(normalizedRoot)) {
    const sliced = file.slice(normalizedRoot.length);
    return sliced.startsWith('/') ? sliced.slice(1) : sliced;
  }
  return file;
};

export const splitRelativePath = (
  relativePath: string,
): { dir: string; name: string } => {
  const slashIndex = relativePath.lastIndexOf('/');
  return {
    dir: slashIndex >= 0 ? relativePath.slice(0, slashIndex) : '',
    name: slashIndex >= 0 ? relativePath.slice(slashIndex + 1) : relativePath,
  };
};

export const rerunPattern = (
  names: string[],
  type: 'case' | 'suite',
): string => {
  // A literal " > " selects the runner's suite-qualified name format.
  const separator = ' > ';
  const fullName = names.filter(Boolean).join(separator);
  const literal = fullName.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
  return `^${literal}${type === 'suite' ? separator : '$'}`;
};

export const openInEditor = (file: string): void => {
  const payload = { type: 'open-in-editor', payload: { file } };
  window.parent?.postMessage(payload, '*');
  const token = (window as ContainerWindow).__RSTEST_BROWSER_OPTIONS__?.wsToken;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['X-Rstest-Token'] = token;
  }
  fetch('/__open-in-editor', {
    method: 'POST',
    headers,
    body: JSON.stringify({ file }),
  }).catch(() => {});
};
