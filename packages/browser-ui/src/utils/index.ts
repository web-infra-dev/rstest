import { RSTEST_TOKEN_HEADER } from '@rstest/browser/protocol';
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

export const openInEditor = (file: string): void => {
  const payload = { type: 'open-in-editor', payload: { file } };
  window.parent?.postMessage(payload, '*');
  const token = (window as ContainerWindow).__RSTEST_BROWSER_OPTIONS__?.wsToken;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers[RSTEST_TOKEN_HEADER] = token;
  }
  fetch('/__open-in-editor', {
    method: 'POST',
    headers,
    body: JSON.stringify({ file }),
  }).catch(() => {});
};
