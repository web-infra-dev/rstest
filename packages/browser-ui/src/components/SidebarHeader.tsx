import { Button, Tooltip } from 'antd';
import type { GlobalToken } from 'antd/es/theme/interface';
import { Moon, Sun, SunMoon } from 'lucide-react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import Logo from '../rstest-logo.svg?react';
import type { ThemeMode } from '../types';
import type { StatusCounts } from './StatusGrid';

type SidebarHeaderProps = {
  theme: ThemeMode;
  onThemeToggle: (theme: ThemeMode) => void;
  isConnected: boolean;
  token: GlobalToken;
  counts: StatusCounts;
  instanceLabel?: string;
};

export const SidebarHeader: React.FC<SidebarHeaderProps> = ({
  theme,
  onThemeToggle,
  isConnected,
  token,
  counts,
  instanceLabel,
}) => {
  const [flashKey, setFlashKey] = useState(0);
  const prevCountsRef = useRef(counts);

  useEffect(() => {
    const prev = prevCountsRef.current;
    prevCountsRef.current = counts;
    if (
      prev.passed !== counts.passed ||
      prev.failed !== counts.failed ||
      prev.running !== counts.running
    ) {
      const timer = setTimeout(() => {
        setFlashKey((k) => k + 1);
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [counts]);

  const total =
    counts.idle +
    counts.running +
    counts.passed +
    counts.failed +
    counts.skipped;

  const getPercent = (count: number) =>
    total === 0 ? 0 : (count / total) * 100;

  const passPercent = getPercent(counts.passed);
  const failPercent = getPercent(counts.failed);
  const runningPercent = getPercent(counts.running);

  const handleCycleTheme = () => {
    if (theme === 'system') onThemeToggle('light');
    else if (theme === 'light') onThemeToggle('dark');
    else onThemeToggle('system');
  };

  const ThemeIcon = {
    system: SunMoon,
    light: Sun,
    dark: Moon,
  }[theme];

  const themeLabels = {
    system: 'Theme: System',
    light: 'Theme: Light',
    dark: 'Theme: Dark',
  };

  return (
    <div
      className="relative flex h-[44px] shrink-0 items-center justify-between gap-2 bg-(--surface) px-2"
      data-testid="sidebar-header"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Logo className="h-5 w-5 shrink-0" />
        <span className="shrink-0 text-[13px] font-semibold tracking-tight text-(--foreground)">
          Rstest
        </span>
        {instanceLabel ? (
          <span
            className="truncate rounded border border-solid border-(--border) bg-(--muted) px-1.5 py-0.5 font-mono text-[10px] leading-none text-(--muted-foreground)"
            data-testid="sidebar-instance-label"
            title={instanceLabel}
          >
            {instanceLabel}
          </span>
        ) : (
          <span className="rounded border border-solid border-(--border) bg-(--muted) px-1.5 py-0.5 font-mono text-[10px] leading-none text-(--muted-foreground)">
            browser
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Tooltip
          title={isConnected ? 'Connected' : 'Connecting...'}
          mouseLeaveDelay={0}
        >
          <span
            className="inline-flex h-5 w-5 cursor-default items-center justify-center"
            aria-label={isConnected ? 'Connected' : 'Connecting'}
          >
            <span
              className={`h-2 w-2 rounded-full ${isConnected ? '' : 'animate-pulse'}`}
              style={{
                backgroundColor: isConnected
                  ? 'var(--ds-green-700)'
                  : 'var(--ds-amber-700)',
              }}
            />
          </span>
        </Tooltip>
        <Tooltip title={themeLabels[theme]} mouseLeaveDelay={0}>
          <Button
            type="text"
            size="small"
            className="flex h-6 w-6 items-center justify-center rounded-md p-0"
            data-testid="theme-toggle"
            icon={<ThemeIcon size={14} strokeWidth={2} />}
            onClick={handleCycleTheme}
            style={{ color: token.colorTextDescription }}
          />
        </Tooltip>
      </div>

      <div
        className="absolute inset-x-0 bottom-0 h-[1px] overflow-hidden"
        style={{ background: 'var(--border)' }}
      >
        {total > 0 && (
          <>
            <div
              key={`pass-${flashKey}`}
              className={`absolute inset-y-0 left-0 h-full transition-all duration-500 ease-[cubic-bezier(0.4,0,0.2,1)] ${flashKey > 0 ? 'progress-flash-active' : ''}`}
              style={{
                width: `${passPercent}%`,
                background: 'var(--ds-green-700)',
                zIndex: 3,
                color: 'var(--ds-green-700)',
              }}
            />
            <div
              key={`fail-${flashKey}`}
              className={`absolute inset-y-0 left-0 h-full transition-all duration-500 ease-[cubic-bezier(0.4,0,0.2,1)] ${flashKey > 0 ? 'progress-flash-active' : ''}`}
              style={{
                width: `${passPercent + failPercent}%`,
                background: 'var(--ds-red-800)',
                zIndex: 2,
                color: 'var(--ds-red-800)',
              }}
            />
            <div
              key={`run-${flashKey}`}
              className={`absolute inset-y-0 left-0 h-full transition-all duration-500 ease-[cubic-bezier(0.4,0,0.2,1)] ${flashKey > 0 ? 'progress-flash-active' : ''}`}
              style={{
                width: `${passPercent + failPercent + runningPercent}%`,
                background: 'var(--ds-amber-700)',
                zIndex: 1,
                color: 'var(--ds-amber-700)',
              }}
            />
          </>
        )}
      </div>
    </div>
  );
};
