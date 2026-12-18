import { describe, expect, it, rs } from '@rstest/core';
import { resolveColorEnabled } from '../../src/utils/logger';

describe('isDebug', () => {
  it.each([
    ['other,RSTEST', true],
    ['rsbuild', true],
    ['builder', true],
    ['*', true],
    ['rstest:bundle-coverage', false],
    ['', false],
  ] as const)(
    'uses DEBUG=%s at module initialization',
    async (debug, enabled) => {
      rs.stubEnv('DEBUG', debug);
      try {
        rs.resetModules();
        const logger = await import('../../src/utils/logger');
        expect(logger.isDebug).toBe(enabled);
        rs.stubEnv('DEBUG', enabled ? '' : 'rstest');
        expect(logger.isDebug).toBe(enabled);
      } finally {
        rs.unstubAllEnvs();
      }
    },
  );
});

describe('CI error output', () => {
  it.each([
    { force: '1', noColor: undefined, enabled: true },
    { force: '0', noColor: undefined, enabled: false },
    { force: '1', noColor: '1', enabled: false },
  ])(
    'respects FORCE_COLOR=$force and NO_COLOR=$noColor for both palettes',
    async ({ force, noColor, enabled }) => {
      rs.stubEnv('CI', 'true');
      rs.stubEnv('FORCE_COLOR', force);
      rs.stubEnv('NO_COLOR', noColor);
      try {
        rs.resetModules();
        const { color, failureColor, formatErrorText } =
          await import('../../src/utils/logger');
        const diff = '\u001b[32m- Expected\u001b[39m';
        expect(formatErrorText(diff)).toBe(enabled ? diff : '- Expected');
        expect(color.isColorSupported).toBe(enabled);
        expect(failureColor.isColorSupported).toBe(enabled);
      } finally {
        rs.unstubAllEnvs();
      }
    },
  );
});

describe('resolveColorEnabled', () => {
  it.each([
    {
      name: 'NO_COLOR beats FORCE_COLOR',
      env: { NO_COLOR: '1', FORCE_COLOR: '1' },
      fallback: true,
      expected: false,
    },
    {
      name: 'empty NO_COLOR uses fallback',
      env: { NO_COLOR: '' },
      fallback: true,
      expected: true,
    },
    {
      name: 'FORCE_COLOR=0',
      env: { FORCE_COLOR: '0' },
      fallback: true,
      expected: false,
    },
    {
      name: 'FORCE_COLOR=false',
      env: { FORCE_COLOR: 'false' },
      fallback: true,
      expected: false,
    },
    {
      name: 'empty FORCE_COLOR overrides fallback',
      env: { FORCE_COLOR: '' },
      fallback: false,
      expected: true,
    },
    {
      name: 'no color env uses fallback',
      env: {},
      fallback: false,
      expected: false,
    },
  ])('$name', ({ env, fallback, expected }) => {
    expect(resolveColorEnabled(env, fallback)).toBe(expected);
  });
});
