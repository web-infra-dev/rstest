import fs from 'node:fs/promises';
import type { BrowserCommand, BrowserCommandContext } from '@rstest/core';
import type {
  BrowserContext,
  Frame,
  FrameLocator,
  Locator as PwLocator,
  Page,
} from 'playwright';

type PwCommandContext = BrowserCommandContext<{
  page: Page;
  context: BrowserContext;
  root: Page | FrameLocator;
  frame: () => Promise<Frame>;
  resolveLocator: (locator: unknown) => PwLocator;
}>;

const cleanupEventsByFile = new Map<string, string[]>();

const getEventsFor = (testPath: string): string[] => {
  let events = cleanupEventsByFile.get(testPath);
  if (!events) {
    events = [];
    cleanupEventsByFile.set(testPath, events);
  }
  return events;
};

export const testCommands = {
  getMeta(ctx: PwCommandContext) {
    return {
      projectName: ctx.projectName,
      projectRoot: ctx.projectRoot,
      instanceName: ctx.instanceName,
      browserName: ctx.browserName,
      testPath: ctx.testPath,
      headless: ctx.headless,
      providerName: ctx.provider.name,
    };
  },

  async emulateReducedMotion(
    ctx: PwCommandContext,
    reducedMotion: 'reduce' | 'no-preference',
  ) {
    await ctx.provider.page.emulateMedia({ reducedMotion });
    ctx.onCleanup(() =>
      ctx.provider.page.emulateMedia({ reducedMotion: 'no-preference' }),
    );
  },

  recordCleanup(ctx: PwCommandContext, label: string) {
    const events = getEventsFor(ctx.testPath);
    events.push(`start:${label}`);
    ctx.onCleanup(() => {
      events.push(`cleanup:${label}`);
      if (label.startsWith('file-')) {
        console.log(`COMMAND_CLEANUP:${label}`);
      }
    });
  },

  readCleanupLog(ctx: PwCommandContext) {
    return [...getEventsFor(ctx.testPath)];
  },

  resetCleanupLog(ctx: PwCommandContext) {
    getEventsFor(ctx.testPath).length = 0;
  },

  registerThenThrow(ctx: PwCommandContext, label: string) {
    const events = getEventsFor(ctx.testPath);
    ctx.onCleanup(() => {
      events.push(`cleanup:${label}`);
    });
    throw new Error(`command-failed:${label}`);
  },

  registerFailingCleanup(ctx: PwCommandContext, label: string) {
    ctx.onCleanup(() => {
      throw new Error(`cleanup-failed:${label}`);
    });
  },

  async screenshotLocator(ctx: PwCommandContext, target: unknown) {
    return ctx.provider.resolveLocator(target).screenshot();
  },

  async readTextViaRoot(ctx: PwCommandContext, testId: string) {
    return ctx.provider.root.getByTestId(testId).textContent();
  },

  async evaluateInFrame(ctx: PwCommandContext) {
    const frame = await ctx.provider.frame();
    return frame.evaluate(
      () => document.body.dataset.commandMarker ?? 'missing',
    );
  },

  async setCookieViaContext(
    ctx: PwCommandContext,
    name: string,
    value: string,
  ) {
    const frame = await ctx.provider.frame();
    const url = new URL(frame.url());
    await ctx.provider.context.addCookies([{ name, value, url: url.origin }]);
    ctx.onCleanup(() => ctx.provider.context.clearCookies({ name }));
  },

  async setCdpUserAgent(ctx: PwCommandContext, userAgent: string) {
    const cdp = await ctx.provider.context.newCDPSession(ctx.provider.page);
    await cdp.send('Emulation.setUserAgentOverride', { userAgent });
    ctx.onCleanup(() => cdp.detach());
  },

  echoArgs(
    _ctx: PwCommandContext,
    ...rest: [unknown?, unknown?, unknown?, unknown?]
  ) {
    return {
      length: rest.length,
      values: rest,
    };
  },

  async echoBinary(
    ctx: PwCommandContext,
    payload: Uint8Array,
    wrapped: { bytes: Uint8Array; target?: unknown },
  ) {
    return {
      isUint8Array: payload instanceof Uint8Array,
      received: Array.from(payload),
      wrapped: Array.from(wrapped.bytes),
      targetText: wrapped.target
        ? await ctx.provider.resolveLocator(wrapped.target).textContent()
        : null,
      reversed: Buffer.from([...payload].reverse()),
    };
  },

  async readProjectFile(ctx: PwCommandContext, filepath: string) {
    const safePath = await ctx.assertPathWithinRoot(filepath);
    return fs.readFile(safePath, 'utf-8');
  },
} satisfies Record<string, BrowserCommand<PwCommandContext>>;
