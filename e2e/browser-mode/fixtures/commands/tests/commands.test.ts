import { commands, page } from '@rstest/browser';
import { beforeAll, describe, expect, test } from '@rstest/core';

describe('custom browser commands', () => {
  test('receives invariant ctx metadata and strips commands from browser wire config', async () => {
    const meta = await commands.getMeta();

    expect(meta.projectName).toBe('rstest');
    expect(meta.instanceName).toBe(meta.browserName);
    expect(['chromium', 'firefox', 'webkit']).toContain(meta.browserName);
    expect(meta.providerName).toBe('playwright');
    expect(meta.testPath.replace(/\\/g, '/')).toContain(
      'tests/commands.test.ts',
    );
    expect(meta.projectRoot.length).toBeGreaterThan(0);
    expect(typeof meta.headless).toBe('boolean');

    const browserOptions = (
      window as Window & {
        __RSTEST_BROWSER_OPTIONS__?: {
          projects: Array<Record<string, unknown>>;
        };
      }
    ).__RSTEST_BROWSER_OPTIONS__;
    expect(browserOptions).toBeDefined();
    for (const row of browserOptions!.projects) {
      expect('commands' in row).toBe(false);
    }
  });

  test('applies emulateMedia via ctx.provider.page and registers per-test cleanup', async () => {
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(
      false,
    );
    await commands.emulateReducedMotion('reduce');
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(
      true,
    );
  });

  test('restores emulateMedia automatically before the next test runs', () => {
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(
      false,
    );
  });

  test('runs multiple ctx.onCleanup callbacks in strict LIFO order', async () => {
    await commands.resetCleanupLog();
    await commands.recordCleanup('first');
    await commands.recordCleanup('second');
    await commands.recordCleanup('third');

    expect(await commands.readCleanupLog()).toEqual([
      'start:first',
      'start:second',
      'start:third',
    ]);
  });

  test('observes previous test LIFO cleanups and runs cleanup registered before thrown error', async () => {
    expect(await commands.readCleanupLog()).toEqual([
      'start:first',
      'start:second',
      'start:third',
      'cleanup:third',
      'cleanup:second',
      'cleanup:first',
    ]);

    await commands.resetCleanupLog();
    await expect(commands.registerThenThrow('boom')).rejects.toThrow(
      'command-failed:boom',
    );
  });

  test('observes cleanup from previous throwing command', async () => {
    expect(await commands.readCleanupLog()).toEqual(['cleanup:boom']);
  });

  describe('suite-scoped cleanup from beforeAll', () => {
    beforeAll(async () => {
      await commands.resetCleanupLog();
      await commands.recordCleanup('suite-setup');
    });

    test('keeps suite cleanup alive during first test', async () => {
      expect(await commands.readCleanupLog()).toEqual(['start:suite-setup']);
    });

    test('keeps suite cleanup alive during second test', async () => {
      expect(await commands.readCleanupLog()).toEqual(['start:suite-setup']);
    });
  });

  test('drains suite cleanup after describe finishes', async () => {
    expect(await commands.readCleanupLog()).toEqual([
      'start:suite-setup',
      'cleanup:suite-setup',
    ]);
  });

  test('supports ctx.provider.root, frame(), resolveLocator(), and raw Buffer -> Uint8Array', async () => {
    document.body.innerHTML =
      '<div data-testid="chart" style="width:48px;height:32px;background:#31a281;">Chart OK</div>';
    document.body.dataset.commandMarker = 'frame-alive';

    expect(await commands.readTextViaRoot('chart')).toBe('Chart OK');
    expect(await commands.evaluateInFrame()).toBe('frame-alive');

    const png = await commands.screenshotLocator(page.getByTestId('chart'));
    expect(png).toBeInstanceOf(Uint8Array);
    expect(png.byteLength).toBeGreaterThan(8);
    // PNG magic signature
    expect(Array.from(png.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test('supports ctx.provider.context cookies and native Playwright CDP', async () => {
    await commands.setCookieViaContext('rstest_cmd_cookie', 'cookie-ok');
    expect(document.cookie).toContain('rstest_cmd_cookie=cookie-ok');

    const meta = await commands.getMeta();
    if (meta.browserName === 'chromium') {
      await commands.setCdpUserAgent('RstestCustomAgent/1.0');
      expect(navigator.userAgent).toBe('RstestCustomAgent/1.0');
    } else {
      await expect(
        commands.setCdpUserAgent('RstestCustomAgent/1.0'),
      ).rejects.toThrow();
    }
  });

  test('restores cookie and CDP session after previous test', () => {
    expect(document.cookie).not.toContain('rstest_cmd_cookie=cookie-ok');
    expect(navigator.userAgent).not.toBe('RstestCustomAgent/1.0');
  });

  test('preserves undefined argument positions and round-trips Uint8Array + nested Locator', async () => {
    const echoed = await commands.echoArgs(1, undefined, 'x', undefined);
    expect(echoed.length).toBe(4);
    expect(echoed.values[0]).toBe(1);
    expect(echoed.values[1]).toBeUndefined();
    expect(echoed.values[2]).toBe('x');
    expect(echoed.values[3]).toBeUndefined();

    document.body.innerHTML =
      '<span data-testid="nested-target">Nested!</span>';
    const bytes = new Uint8Array([10, 20, 30, 40]);
    const binaryResult = await commands.echoBinary(bytes, {
      bytes: new Uint8Array([7, 8]),
      target: page.getByTestId('nested-target'),
    });

    expect(binaryResult.isUint8Array).toBe(true);
    expect(binaryResult.received).toEqual([10, 20, 30, 40]);
    expect(binaryResult.wrapped).toEqual([7, 8]);
    expect(binaryResult.targetText).toBe('Nested!');
    expect(binaryResult.reversed).toBeInstanceOf(Uint8Array);
    expect(Array.from(binaryResult.reversed)).toEqual([40, 30, 20, 10]);
  });

  test('enforces ctx.assertPathWithinRoot boundaries and reports unknown commands', async () => {
    const content = await commands.readProjectFile('data/sample.txt');
    expect(content.trim()).toBe('hello from fixture file');

    await expect(commands.readProjectFile('../ports.ts')).rejects.toThrow(
      /outside project root/,
    );
    await expect(commands.readProjectFile('.git/config')).rejects.toThrow(
      /cannot access \.git paths/,
    );
    await expect(commands.missingCommand()).rejects.toThrow(
      /Unknown browser command "missingCommand"/,
    );
  });
});
