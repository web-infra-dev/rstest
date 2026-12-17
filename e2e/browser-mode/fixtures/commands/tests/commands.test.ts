import { commands } from '@rstest/browser';
import { describe, expect, test } from '@rstest/core';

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

  test('applies emulateMedia via ctx.provider.page and restores with onTestFinished', async ({
    onTestFinished,
  }) => {
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(
      false,
    );
    await commands.emulateReducedMotion('reduce');
    onTestFinished(() => commands.emulateReducedMotion('no-preference'));
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(
      true,
    );
  });

  test('observes restored emulateMedia state in the next test', () => {
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(
      false,
    );
  });

  test('supports ctx.provider.root and ctx.provider.frame() in headless and headed modes', async () => {
    document.body.innerHTML =
      '<div data-testid="chart" style="width:48px;height:32px;background:#31a281;">Chart OK</div>';
    document.body.dataset.commandMarker = 'frame-alive';

    expect(await commands.readTextViaRoot('chart')).toBe('Chart OK');
    expect(await commands.evaluateInFrame()).toBe('frame-alive');
  });

  test('supports ctx.provider.context cookies and native Playwright CDP', async ({
    onTestFinished,
  }) => {
    await commands.setCookieViaContext('rstest_cmd_cookie', 'cookie-ok');
    onTestFinished(() => commands.clearCookieViaContext('rstest_cmd_cookie'));
    expect(document.cookie).toContain('rstest_cmd_cookie=cookie-ok');

    const meta = await commands.getMeta();
    if (meta.browserName === 'chromium') {
      await commands.setCdpUserAgent('RstestCustomAgent/1.0');
      onTestFinished(() => commands.clearCdpUserAgent());
      expect(navigator.userAgent).toBe('RstestCustomAgent/1.0');
    } else {
      await expect(
        commands.setCdpUserAgent('RstestCustomAgent/1.0'),
      ).rejects.toThrow();
    }
  });

  test('round-trips JSON payloads, reads host files, and rejects unknown commands', async () => {
    expect(
      await commands.echoJson({
        count: 41,
        tags: ['a', 'b'],
        nested: { ok: true },
      }),
    ).toEqual({
      count: 42,
      tags: ['a', 'b'],
      nested: { ok: true },
    });

    const content = await commands.readProjectFile('data/sample.txt');
    expect(content.trim()).toBe('hello from fixture file');

    await expect(commands.missingCommand()).rejects.toThrow(
      /Unknown browser command "missingCommand"/,
    );
  });

  test('rejects empty-message errors and normalizes JSON consistently across headed and headless', async () => {
    await expect(commands.throwEmptyError()).rejects.toThrow();
    expect(await commands.noopVoid()).toBeUndefined();

    const inputProto = JSON.parse('{"__proto__":{"in":"ok"}}') as Record<
      string,
      unknown
    >;
    const result = await commands.jsonEdgeCases(
      new Date('2026-06-07T08:09:10.000Z'),
      inputProto,
    );
    expect(result.receivedDateType).toBe('string');
    expect(result.receivedDate).toBe('2026-06-07T08:09:10.000Z');
    expect(result.receivedOwnProto).toBe(true);
    expect(typeof result.outputDate).toBe('string');
    expect(result.outputDate).toBe('2026-01-02T03:04:05.000Z');
    expect(Object.hasOwn(result.outputProto, '__proto__')).toBe(true);
  });
});
