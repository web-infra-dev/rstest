import { afterEach, describe, expect, it, rs } from '@rstest/core';
import {
  hasStructuredStdoutReporter,
  prepareCli,
  showRstest,
} from '../../src/cli/prepare';
import { logger } from '../../src/utils/logger';

describe('hasStructuredStdoutReporter', () => {
  it('detects reporters writing structured documents to stdout', () => {
    expect(hasStructuredStdoutReporter('json')).toBe(true);
    expect(hasStructuredStdoutReporter('md')).toBe(true);
    expect(hasStructuredStdoutReporter('junit')).toBe(true);
    expect(hasStructuredStdoutReporter(['json'])).toBe(true);
    expect(hasStructuredStdoutReporter([['json', {}]])).toBe(true);
    expect(hasStructuredStdoutReporter([['json', { outputPath: '' }]])).toBe(
      true,
    );
    expect(hasStructuredStdoutReporter([['junit', {}]])).toBe(true);
    expect(hasStructuredStdoutReporter([['md', { preset: 'compact' }]])).toBe(
      true,
    );
    expect(hasStructuredStdoutReporter(['md', {}])).toBe(true);
  });

  it('ignores terminal, file-output, and custom reporters', () => {
    expect(hasStructuredStdoutReporter(undefined)).toBe(false);
    expect(hasStructuredStdoutReporter('default')).toBe(false);
    expect(hasStructuredStdoutReporter(['default', 'github-actions'])).toBe(
      false,
    );
    expect(hasStructuredStdoutReporter(['verbose', 'dot', 'blob'])).toBe(false);
    expect(
      hasStructuredStdoutReporter([['json', { outputPath: 'report.json' }]]),
    ).toBe(false);
    expect(
      hasStructuredStdoutReporter([['junit', { outputPath: 'junit.xml' }]]),
    ).toBe(false);
    expect(
      hasStructuredStdoutReporter([
        'default',
        ['json', { outputPath: 'report.json' }],
        ['junit', { outputPath: 'junit.xml' }],
      ]),
    ).toBe(false);
    expect(hasStructuredStdoutReporter([{}])).toBe(false);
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
