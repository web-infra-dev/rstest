import type { RetryConfig, SerializedRetryConfig } from '../types';

/**
 * Wire-format codec for serializing `RegExp` config values (such as
 * `testNamePattern` and `retry.condition`) across the pool / browser-host
 * boundary.
 *
 * The encoder ({@link wrapRegex}) and decoder ({@link unwrapRegex}) are the
 * single owner of the `RSTEST_REGEXP:` sentinel and its flag grammar, so the two
 * ends can never drift. This module is intentionally free of Node-only imports
 * so it can be re-exported from the browser-runtime surface
 * (`@rstest/core/internal/browser-runtime`) and bundled into the browser client.
 */
const REGEXP_FLAG_PREFIX = 'RSTEST_REGEXP:';

export const isRegExp = (value: unknown): value is RegExp =>
  value instanceof RegExp ||
  Object.prototype.toString.call(value) === '[object RegExp]';

export const wrapRegex = (value: RegExp): string =>
  `${REGEXP_FLAG_PREFIX}${value.toString()}`;

export const unwrapRegex = (value: string): string | RegExp => {
  if (!value.startsWith(REGEXP_FLAG_PREFIX)) {
    return value;
  }
  const raw = value.slice(REGEXP_FLAG_PREFIX.length);
  // Mirror `RegExp.prototype.toString`, which can emit any of `d g i m s u v y`.
  // The previous `[gimuy]` charset silently failed to decode patterns carrying
  // the `d`, `s`, or `v` flag, leaving the raw sentinel string in place (so the
  // pattern matched nothing in browser mode).
  const match = raw.match(/^\/(.+)\/([dgimsuvy]*)$/);
  if (!match) {
    return value;
  }
  const [, pattern, flags] = match;
  return new RegExp(pattern!, flags);
};

export const deserializeRuntimeConfig = <
  T extends {
    testNamePattern?: string | RegExp;
    retry: SerializedRetryConfig;
  },
>(
  config: T,
): Omit<T, 'retry'> & { retry: RetryConfig } => {
  const { testNamePattern, retry } = config;
  const restoredTestNamePattern =
    typeof testNamePattern === 'string'
      ? unwrapRegex(testNamePattern)
      : testNamePattern;

  let restoredRetry: RetryConfig;
  if (
    typeof retry === 'object' &&
    retry !== null &&
    typeof retry.condition === 'string'
  ) {
    const decoded = unwrapRegex(retry.condition);
    restoredRetry = {
      ...retry,
      condition: isRegExp(decoded) ? decoded : undefined,
    };
  } else {
    // Narrowed: `retry.condition` is not a wire-encoded string, so `retry`
    // already conforms to `RetryConfig`.
    restoredRetry = retry as RetryConfig;
  }

  if (restoredTestNamePattern === testNamePattern && restoredRetry === retry) {
    return config as Omit<T, 'retry'> & { retry: RetryConfig };
  }

  return {
    ...config,
    testNamePattern: restoredTestNamePattern,
    retry: restoredRetry,
  };
};
