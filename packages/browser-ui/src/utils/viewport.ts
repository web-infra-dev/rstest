import type { BrowserViewport } from '@rstest/browser/protocol';
import {
  type DevicePreset,
  getPresetInfo,
  isDevicePreset,
} from './viewportPresets';

export type ViewportSelection =
  | { mode: 'full' }
  | { mode: 'responsive'; width: number; height: number }
  | {
      mode: 'preset';
      preset: DevicePreset;
      orientation: 'portrait' | 'landscape';
    };

export const clamp = (n: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, n));

export const viewportSizeOf = (
  selection: ViewportSelection,
): { width: number; height: number } | null => {
  if (selection.mode === 'full') {
    return null;
  }

  if (selection.mode === 'responsive') {
    return { width: selection.width, height: selection.height };
  }

  const info = getPresetInfo(selection.preset);
  return selection.orientation === 'landscape'
    ? { width: info.height, height: info.width }
    : { width: info.width, height: info.height };
};

/**
 * Sole owner of the "valid responsive dimensions" rule: both axes must be
 * finite and strictly positive. Shared by {@link selectionFromConfig} (decoding
 * a config object) and `readStoredViewport` in main.tsx (decoding persisted
 * localStorage state) so a future viewport field can never diverge between the
 * two decoders.
 */
export const isPositiveFiniteSize = (width: number, height: number): boolean =>
  Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0;

export const selectionFromConfig = (
  viewport: BrowserViewport | undefined,
): ViewportSelection => {
  // Default: fill the preview panel.
  if (!viewport) {
    return { mode: 'full' };
  }

  if (typeof viewport === 'string' && isDevicePreset(viewport)) {
    return {
      mode: 'preset',
      preset: viewport,
      orientation: 'portrait',
    };
  }

  if (
    typeof viewport === 'object' &&
    typeof viewport.width === 'number' &&
    typeof viewport.height === 'number' &&
    isPositiveFiniteSize(viewport.width, viewport.height)
  ) {
    // In DevTools terms, this is a custom responsive viewport.
    return {
      mode: 'responsive',
      width: viewport.width,
      height: viewport.height,
    };
  }

  return { mode: 'full' };
};
