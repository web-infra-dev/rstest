// @ts-expect-error - @test-alias is defined via resolve.alias in rstest.config.mts
import { ALIASED_VALUE } from '@test-alias';
import { expect as rstestExpect } from '@rstest/core';

// This test uses globals: true config
describe('globals config', () => {
  it('should have global describe and it', () => {
    // If this runs, globals are working
    expect(typeof describe).toBe('function');
    expect(typeof it).toBe('function');
    expect(typeof expect).toBe('function');
  });

  it('should have browser globals', () => {
    expect(typeof window).toBe('object');
    expect(typeof document).toBe('object');
    expect(typeof navigator).toBe('object');
  });
});

describe('rsbuild config options', () => {
  it('serves the runner bundle without compression by default', async () => {
    const response = await fetch('/static/js/runner.js');
    expect(response.ok).toBe(true);
    expect(response.headers.get('content-encoding')).toBeNull();
  });

  it('should support source.define', () => {
    // @ts-expect-error - __TEST_DEFINE__ is defined via source.define in rstest.config.mts
    expect(__TEST_DEFINE__).toBe('define-value');
  });

  it('should support resolve.alias', () => {
    expect(ALIASED_VALUE).toBe('aliased-module-works');
  });

  it(`should use configured server.host (${window.location.hostname})`, () => {
    expect(window.location.hostname).toBe(
      // @ts-expect-error - __EXPECTED_SERVER_HOST__ is defined via modifyRstestConfig in rstest.config.mts
      __EXPECTED_SERVER_HOST__ ?? 'localhost',
    );
  });
});

describe('expect config', () => {
  it('should apply expect.poll defaults', async () => {
    await rstestExpect(
      rstestExpect.poll(() => false).toBe(true),
    ).rejects.toThrow('Matcher did not succeed in 200ms');

    let attempts = 0;
    await rstestExpect
      .poll(() => ++attempts)
      .toBe(3)
      .finally(() => {
        expect(attempts).toBe(3);
      });
  });
});
