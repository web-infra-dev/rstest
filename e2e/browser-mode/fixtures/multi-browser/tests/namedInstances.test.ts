import { page } from '@rstest/browser';
import { expect, test } from '@rstest/core';

const {
  innerWidth,
  navigator: { language },
} = window;
const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
const isDesktop = innerWidth === 820;

test(`runs ${isDesktop ? 'desktop' : 'mobile'} viewport and locale`, () => {
  expect([innerWidth, language, timeZone]).toEqual(
    isDesktop
      ? [820, 'en-GB', 'Pacific/Honolulu']
      : [390, 'fr-FR', 'Pacific/Honolulu'],
  );
});

test('isolates screenshot baselines per custom instance name', async () => {
  const swatch = document.createElement('div');
  swatch.id = 'swatch';
  swatch.style.cssText = `width: 20px; height: 20px; background: ${
    isDesktop ? 'rgb(20, 80, 180)' : 'rgb(180, 40, 20)'
  }`;
  document.body.replaceChildren(swatch);
  await expect(page.locator('#swatch')).toMatchScreenshot('swatch');
});
