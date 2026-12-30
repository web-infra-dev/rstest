import type { GlobalToken } from 'antd/es/theme/interface';
import type React from 'react';
import { useLayoutEffect, useRef } from 'react';
import type { ViewportSelection } from '../utils/viewport';
import { clamp, viewportSizeOf } from '../utils/viewport';

type ViewportFrameProps = {
  token: GlobalToken;
  selection: ViewportSelection;
  active: boolean;
  onResponsiveResize?: (size: { width: number; height: number }) => void;
  children: React.ReactNode;
  ['data-testid']?: string;
  ['data-test-project']?: string;
  ['data-test-file']?: string;
};

export const ViewportFrame: React.FC<ViewportFrameProps> = ({
  token,
  selection,
  active,
  onResponsiveResize,
  children,
  ...dataAttrs
}) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const size = viewportSizeOf(selection);
  const resizable = selection.mode === 'responsive' && !!onResponsiveResize;

  useLayoutEffect(() => {
    if (!active) return;
    if (selection.mode !== 'responsive') return;
    if (!onResponsiveResize) return;

    const el = ref.current;
    if (!el) return;

    let initial = true;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;

      // The first ResizeObserver callback may run before layout settles.
      // Ignore it to avoid clobbering the intended initial size.
      if (initial) {
        initial = false;
        return;
      }

      if (rect.width <= 0 || rect.height <= 0) {
        return;
      }

      const width = clamp(Math.round(rect.width), 1, 10000);
      const height = clamp(Math.round(rect.height), 1, 10000);

      // Avoid dispatch loops due to sub-pixel rounding.
      if (width === selection.width && height === selection.height) {
        return;
      }

      onResponsiveResize({ width, height });
    });

    ro.observe(el);
    return () => ro.disconnect();
  }, [active, selection, onResponsiveResize]);

  // One element tree for every viewport mode, `size` only choosing styles: a
  // structural difference between modes would remount the runner iframe on a
  // viewport switch, silently destroying a possibly-running document.
  return (
    <div
      className={
        size
          ? 'flex h-full w-full items-start justify-start overflow-auto'
          : 'h-full w-full'
      }
      style={{ background: token.colorBgContainer }}
    >
      <div
        ref={ref}
        className={size ? 'group relative shrink-0' : 'h-full w-full'}
        style={
          size
            ? {
                width: size.width,
                height: size.height,
                // Tailwind sets `box-sizing: border-box` globally.
                // Ensure the configured viewport matches the iframe content box.
                boxSizing: 'content-box',
                borderRight: `1px solid ${token.colorBorder}`,
                borderBottom: `1px solid ${token.colorBorder}`,
                borderRadius: 0,
                background: token.colorBgContainer,
                // CSS resize only works when overflow is not `visible`.
                overflow: 'hidden',
                resize: resizable ? 'both' : 'none',
                minWidth: resizable ? 1 : undefined,
                minHeight: resizable ? 1 : undefined,
                maxWidth: resizable ? 10000 : undefined,
                maxHeight: resizable ? 10000 : undefined,
              }
            : { background: token.colorBgContainer }
        }
        {...dataAttrs}
      >
        {children}
      </div>
    </div>
  );
};
