import type { BrowserHostConfig } from '../types';

export const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 16_000, 30_000];

export const createWebSocketUrl = (
  wsPort: number,
  containerId?: string,
  wsToken?: string,
): string => {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = `${protocol}//${window.location.hostname}:${wsPort}`;
  const params = new URLSearchParams();
  if (containerId) {
    params.set('containerId', containerId);
  }
  if (wsToken) {
    params.set('token', wsToken);
  }
  const query = params.toString();
  return query ? `${base}/?${query}` : base;
};

/**
 * Strip container-only WebSocket credentials before forwarding host config
 * into test runner iframes.
 */
export const toRunnerHostConfig = (
  options: BrowserHostConfig,
): BrowserHostConfig => {
  const { wsPort: _wsPort, wsToken: _wsToken, ...runnerOptions } = options;
  return runnerOptions;
};

export const resolveRunnerOrigin = (
  options: {
    projectRunnerUrls?: Record<string, string>;
    runnerUrl?: string;
  },
  projectName: string | undefined,
): string => {
  const base = resolveRunnerBase(options, projectName);
  if (!base) {
    return window.location.origin;
  }
  try {
    return new URL(base).origin;
  } catch {
    return window.location.origin;
  }
};

export const getAllowedRunnerOrigins = (options: {
  projectRunnerUrls?: Record<string, string>;
  runnerUrl?: string;
}): Set<string> => {
  const origins = new Set<string>([window.location.origin]);
  for (const raw of [
    options.runnerUrl,
    ...Object.values(options.projectRunnerUrls ?? {}),
  ]) {
    if (!raw) {
      continue;
    }
    try {
      origins.add(new URL(raw).origin);
    } catch {
      // Ignore malformed URLs.
    }
  }
  return origins;
};

/**
 * Resolve the runner origin for a test file's project. Each browser project
 * runs on its own dev server, so the container must load that file's iframe
 * from the project's own origin. Falls back to the container-level `runnerUrl`
 * (and ultimately the container origin) when no per-project URL is known.
 */
export const resolveRunnerBase = (
  options: {
    projectRunnerUrls?: Record<string, string>;
    runnerUrl?: string;
  },
  projectName: string | undefined,
): string | undefined => {
  if (projectName && options.projectRunnerUrls?.[projectName]) {
    return options.projectRunnerUrls[projectName];
  }
  return options.runnerUrl;
};

/**
 * The runner URL deliberately carries NO run identity: identity is conferred
 * over the config handshake at document boot, and a URL-borne runId would be
 * one HMR full reload away from naming a dead run. Fresh navigation per run is
 * guaranteed by the iframe's React key (the lease's `boot` counter), not by
 * URL differences.
 */
export const createRunnerUrl = (
  testFile: string,
  runnerBase?: string,
  testNamePattern?: string,
): string => {
  const base = runnerBase || window.location.origin;
  const url = new URL('/runner.html', base);
  url.searchParams.set('testFile', testFile);
  if (testNamePattern) {
    url.searchParams.set('testNamePattern', testNamePattern);
  }
  return url.toString();
};
