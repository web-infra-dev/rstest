import fs from 'node:fs/promises';
import path from 'node:path';
import type { BrowserCommand, BrowserCommandContext } from '@rstest/core';
import type {
  BrowserContext,
  CDPSession,
  Frame,
  FrameLocator,
  Page,
} from 'playwright';

type PwCommandContext = BrowserCommandContext<{
  page: Page;
  context: BrowserContext;
  root: Page | FrameLocator;
  frame: () => Promise<Frame>;
}>;

const cdpSessions = new WeakMap<Page, CDPSession>();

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
  },

  async clearCookieViaContext(ctx: PwCommandContext, name: string) {
    await ctx.provider.context.clearCookies({ name });
  },

  async setCdpUserAgent(ctx: PwCommandContext, userAgent: string) {
    const cdp = await ctx.provider.context.newCDPSession(ctx.provider.page);
    cdpSessions.set(ctx.provider.page, cdp);
    await cdp.send('Emulation.setUserAgentOverride', { userAgent });
  },

  async clearCdpUserAgent(ctx: PwCommandContext) {
    const cdp = cdpSessions.get(ctx.provider.page);
    if (cdp) {
      cdpSessions.delete(ctx.provider.page);
      await cdp.detach();
    }
  },

  echoJson(
    _ctx: PwCommandContext,
    payload: { count: number; tags: string[]; nested: { ok: boolean } },
  ) {
    return {
      ...payload,
      count: payload.count + 1,
    };
  },

  async readProjectFile(ctx: PwCommandContext, relativePath: string) {
    return fs.readFile(path.resolve(ctx.projectRoot, relativePath), 'utf-8');
  },

  throwEmptyError(_ctx: PwCommandContext) {
    throw new Error();
  },

  noopVoid(_ctx: PwCommandContext): void {},

  jsonEdgeCases(
    _ctx: PwCommandContext,
    inputDate: unknown,
    protoPayload: Record<string, unknown>,
  ) {
    return {
      receivedDateType: typeof inputDate,
      receivedDate: inputDate,
      receivedOwnProto: Object.hasOwn(protoPayload, '__proto__'),
      outputDate: new Date('2026-01-02T03:04:05.000Z'),
      outputProto: JSON.parse('{"__proto__":{"tag":"preserved"}}') as Record<
        string,
        unknown
      >,
    };
  },
} satisfies Record<string, BrowserCommand<PwCommandContext>>;
