import { commands } from '@rstest/browser';
import { afterAll, beforeAll, describe, expect, it } from '@rstest/core';

describe('case command cleanup failure', () => {
  afterAll(() => {
    console.log('ENCLOSING_AFTER_ALL_RAN');
  });

  it('attributes case cleanup error without aborting the file', async ({
    onTestFailed,
  }) => {
    onTestFailed(() => {
      console.log('CASE_CLEANUP_ON_FAILED_RAN');
    });
    await commands.registerFailingCleanup('case-cleanup-boom');
    expect(1).toBe(1);
  });

  it('still runs subsequent tests after a cleanup failure', () => {
    console.log('FOLLOWUP_TEST_RAN');
    expect(true).toBe(true);
  });
});

describe('suite command cleanup failure', () => {
  beforeAll(async () => {
    await commands.registerFailingCleanup('suite-cleanup-boom');
  });

  it('runs tests inside suite whose cleanup fails', () => {
    expect(1).toBe(1);
  });
});

it('runs subsequent top-level tests after a failing suite cleanup', () => {
  console.log('AFTER_SUITE_CLEANUP_TEST_RAN');
  expect(1).toBe(1);
});
