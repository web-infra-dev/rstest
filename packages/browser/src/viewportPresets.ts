import type { DevicePreset } from '@rstest/core/internal/browser';

/**
 * Runtime source of truth for browser viewport presets.
 *
 * Keyed by `DevicePreset` from `@rstest/core` so `defineConfig` autocomplete
 * and runtime dimensions stay locked together at compile time.
 *
 * Upstream source of truth for ids/dimensions is the Chrome DevTools emulated
 * device list — mirror each device's `screen.vertical` `{ width, height }`:
 * https://github.com/ChromeDevTools/devtools-frontend/blob/main/front_end/models/emulation/EmulatedDevices.ts
 * Last verified in sync (all 17): 2026-04-22, devtools-frontend commit abaac05e.
 */
type BrowserViewportSize = {
  width: number;
  height: number;
};

export const BROWSER_VIEWPORT_PRESET_DIMENSIONS: Record<
  DevicePreset,
  BrowserViewportSize
> = {
  iPhoneSE: { width: 375, height: 667 },
  iPhoneXR: { width: 414, height: 896 },
  iPhone12Pro: { width: 390, height: 844 },
  iPhone14ProMax: { width: 430, height: 932 },
  Pixel7: { width: 412, height: 915 },
  SamsungGalaxyS8Plus: { width: 360, height: 740 },
  SamsungGalaxyS20Ultra: { width: 412, height: 915 },
  iPadMini: { width: 768, height: 1024 },
  iPadAir: { width: 820, height: 1180 },
  iPadPro: { width: 1024, height: 1366 },
  SurfacePro7: { width: 912, height: 1368 },
  SurfaceDuo: { width: 540, height: 720 },
  GalaxyZFold5: { width: 344, height: 882 },
  AsusZenbookFold: { width: 853, height: 1280 },
  SamsungGalaxyA51A71: { width: 412, height: 914 },
  NestHub: { width: 1024, height: 600 },
  NestHubMax: { width: 1280, height: 800 },
};

export const BROWSER_VIEWPORT_PRESET_IDS: readonly DevicePreset[] = Object.keys(
  BROWSER_VIEWPORT_PRESET_DIMENSIONS,
) as DevicePreset[];

const BROWSER_VIEWPORT_PRESET_ID_SET: ReadonlySet<string> = new Set(
  BROWSER_VIEWPORT_PRESET_IDS,
);

export const resolveBrowserViewportPreset = (
  presetId: string,
): BrowserViewportSize | null => {
  return BROWSER_VIEWPORT_PRESET_ID_SET.has(presetId)
    ? BROWSER_VIEWPORT_PRESET_DIMENSIONS[presetId as DevicePreset]
    : null;
};
