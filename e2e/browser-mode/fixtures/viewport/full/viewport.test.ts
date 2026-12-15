import { page } from '@rstest/browser';
import { beforeAll, describe, expect, test } from '@rstest/core';

const initial = { width: window.innerWidth, height: window.innerHeight };

test('defaults to 1280x720 when browser.viewport is omitted', () => {
  expect(initial).toEqual({ width: 1280, height: 720 });
  expect(window.innerWidth).toBe(1280);
  expect(window.innerHeight).toBe(720);
  expect(window.matchMedia('(min-width: 1280px)').matches).toBe(true);
  expect(window.matchMedia('(max-width: 1279px)').matches).toBe(false);
  expect(window.matchMedia('(min-height: 720px)').matches).toBe(true);
  expect(window.matchMedia('(max-height: 719px)').matches).toBe(false);
  if (window.frameElement) {
    expect(
      window.frameElement.closest('[data-testid="viewport-resizer"]'),
    ).not.toBeNull();
    expect(
      window.frameElement.ownerDocument.querySelector(
        '[data-testid="viewport-button"]',
      )?.textContent,
    ).toContain('1280 x 720');
  }
});

test('resizes a viewport without an explicit size', async () => {
  await page.viewport(600, 400);
  expect(window.innerWidth).toBe(600);
  expect(window.innerHeight).toBe(400);
  expect(window.matchMedia('(min-width: 1280px)').matches).toBe(false);
  expect(window.matchMedia('(max-width: 600px)').matches).toBe(true);
});

test('restores the default 1280x720 viewport after page.viewport()', () => {
  expect(window.innerWidth).toBe(1280);
  expect(window.innerHeight).toBe(720);
  expect(window.matchMedia('(min-width: 1280px)').matches).toBe(true);
  expect(window.matchMedia('(max-width: 1279px)').matches).toBe(false);
});

test.skipIf(!window.frameElement)(
  'can hover both edges of a viewport wider than the headed preview',
  async ({ onTestFinished }) => {
    await page.viewport(initial.width * 2, 400);
    const edges = document.createElement('div');
    edges.style.cssText = 'display: flex; justify-content: space-between';
    edges.innerHTML = '<button>Left edge</button><button>Right edge</button>';
    document.body.append(edges);
    onTestFinished(() => edges.remove());

    await page.getByRole('button', { name: 'Right edge' }).hover();
    await page.getByRole('button', { name: 'Left edge' }).hover();
  },
);

test.skipIf(!window.frameElement)(
  'applies explicit dimensions after the headed panel changes',
  async () => {
    const container = window.frameElement?.parentElement?.parentElement;
    if (!container) throw new Error('Expected a headed viewport container.');
    const originalWidth = container.style.width;
    try {
      await page.viewport(600, 400);
      container.style.width = `${initial.width - 40}px`;
      await page.viewport(initial.width, initial.height);
      expect(window.innerWidth).toBe(initial.width);
      expect(window.innerHeight).toBe(initial.height);
    } finally {
      container.style.width = originalWidth;
    }
  },
);

test.concurrent('rejects concurrent viewport changes', async () => {
  await expect(page.viewport(600, 400)).rejects.toThrow('concurrent tests');
});

describe('beforeAll viewport changes', () => {
  beforeAll(async () => {
    await page.viewport(700, 500);
  });
  test('uses the beforeAll size for the first test', () => {
    expect(window.innerWidth).toBe(700);
  });
  test('restores the initial viewport for the following test', () => {
    expect(window.innerWidth).toBe(initial.width);
    expect(window.innerHeight).toBe(initial.height);
  });
});

test('restores the initial size and headed UI mode', () => {
  expect(window.innerWidth).toBe(1280);
  expect(window.innerHeight).toBe(720);
  if (window.frameElement) {
    expect(
      window.frameElement.closest('[data-testid="viewport-resizer"]'),
    ).not.toBeNull();
  }
});

describe('suite with only skipped concurrent children', () => {
  beforeAll(async () => {
    await page.viewport(700, 500);
  });
  test('allows the hook to resize', () => {
    expect(window.innerWidth).toBe(700);
  });
  test.concurrent.skip('does not make the suite concurrent', () => {});
  describe.concurrent('suite with no runnable tests', () => {
    test.skip('does not make the parent concurrent', () => {});
  });
});
