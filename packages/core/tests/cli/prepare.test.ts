import { afterEach, describe, expect, it, rs } from '@rstest/core';
import {
  prepareCli,
  shouldOmitCliBanner,
  showRstest,
} from '../../src/cli/prepare';
import { logger } from '../../src/utils/logger';

describe('shouldOmitCliBanner', () => {
  it('omits the banner for reporters writing structured documents to stdout', () => {
    expect(shouldOmitCliBanner('json')).toBe(true);
    expect(shouldOmitCliBanner('md')).toBe(true);
    expect(shouldOmitCliBanner('junit')).toBe(true);
    expect(shouldOmitCliBanner(['json'])).toBe(true);
    expect(shouldOmitCliBanner([['json', {}]])).toBe(true);
    expect(shouldOmitCliBanner([['json', { outputPath: '' }]])).toBe(true);
    expect(shouldOmitCliBanner([['junit', {}]])).toBe(true);
    expect(shouldOmitCliBanner([['md', { preset: 'compact' }]])).toBe(true);
    expect(shouldOmitCliBanner(['md', {}])).toBe(true);
  });

  it('keeps the banner for terminal, mixed terminal+structured, file-output, and custom reporters', () => {
    expect(shouldOmitCliBanner(undefined)).toBe(false);
    expect(shouldOmitCliBanner('default')).toBe(false);
    expect(shouldOmitCliBanner(['default', 'github-actions'])).toBe(false);
    expect(shouldOmitCliBanner(['verbose', 'dot', 'blob'])).toBe(false);
    expect(shouldOmitCliBanner(['default', 'json'])).toBe(false);
    expect(shouldOmitCliBanner([['verbose', {}], 'md'])).toBe(false);
    expect(shouldOmitCliBanner(['dot', 'junit'])).toBe(false);
    expect(shouldOmitCliBanner([['json', { outputPath: 'report.json' }]])).toBe(
      false,
    );
    expect(shouldOmitCliBanner([['junit', { outputPath: 'junit.xml' }]])).toBe(
      false,
    );
    expect(
      shouldOmitCliBanner([
        'default',
        ['json', { outputPath: 'report.json' }],
        ['junit', { outputPath: 'junit.xml' }],
      ]),
    ).toBe(false);
    expect(shouldOmitCliBanner([{}])).toBe(false);
  });
});

describe('prepareCli and showRstest', () => {
  const originalExecPath = process.env.npm_execpath;

  afterEach(() => {
    rs.restoreAllMocks();
    if (originalExecPath === undefined) {
      delete process.env.npm_execpath;
    } else {
      process.env.npm_execpath = originalExecPath;
    }
  });

  it('keeps the leading blank line inside showRstest rather than prepareCli', () => {
    delete process.env.npm_execpath;
    const logSpy = rs.spyOn(logger, 'log').mockImplementation(() => {});
    const greetSpy = rs.spyOn(logger, 'greet').mockImplementation(() => {});

    prepareCli();
    expect(logSpy).not.toHaveBeenCalled();

    showRstest();
    expect(logSpy).toHaveBeenCalledTimes(2);
    expect(greetSpy).toHaveBeenCalledOnce();
  });
});
