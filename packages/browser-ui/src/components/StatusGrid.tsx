import { Tooltip } from 'antd';
import { CheckCircle2, CircleDashed, Loader, XCircle } from 'lucide-react';
import type React from 'react';
import { memo } from 'react';

/* cspell:ignore nums */
export type StatusCounts = {
  idle: number;
  running: number;
  passed: number;
  failed: number;
  skipped: number;
};

type StatusItem = {
  key: 'passed' | 'failed' | 'skipped' | 'running';
  count: number;
  active: boolean;
  icon: React.ReactNode;
  iconColor: string;
  countColor: string;
  tooltip: string;
  pulse?: boolean;
};

export const StatusGrid: React.FC<{
  counts: StatusCounts;
  isRunning: boolean;
}> = memo(({ counts, isRunning }) => {
  const isFileLoading = isRunning && counts.running === 0;
  const hasPassed = counts.passed > 0;
  const hasFailed = counts.failed > 0;

  const items: StatusItem[] = [
    {
      key: 'passed',
      count: counts.passed,
      active: hasPassed,
      icon: <CheckCircle2 size={14} strokeWidth={2} />,
      iconColor: hasPassed ? 'var(--ds-green-700)' : 'var(--accents-4)',
      countColor: hasPassed ? 'var(--ds-green-900)' : 'var(--muted-foreground)',
      tooltip: `${counts.passed} passed`,
    },
    {
      key: 'failed',
      count: counts.failed,
      active: hasFailed,
      icon: <XCircle size={14} strokeWidth={2} />,
      iconColor: hasFailed ? 'var(--ds-red-800)' : 'var(--accents-4)',
      countColor: hasFailed ? 'var(--ds-red-900)' : 'var(--muted-foreground)',
      tooltip: `${counts.failed} failed`,
    },
  ];

  if (counts.skipped > 0) {
    items.push({
      key: 'skipped',
      count: counts.skipped,
      active: true,
      icon: <CircleDashed size={14} strokeWidth={2} />,
      iconColor: 'var(--accents-5)',
      countColor: 'var(--muted-foreground)',
      tooltip: `${counts.skipped} skipped`,
    });
  }

  if (counts.running > 0 || isFileLoading) {
    items.push({
      key: 'running',
      count: counts.running,
      active: true,
      icon: <Loader size={14} strokeWidth={2} className="animate-spin" />,
      iconColor: 'var(--ds-amber-700)',
      countColor: 'var(--ds-amber-900)',
      tooltip: isFileLoading ? 'Running tests...' : `${counts.running} running`,
      pulse: isFileLoading,
    });
  }

  return (
    <div className="flex cursor-default select-none items-center gap-3 text-[12px] leading-none">
      {items.map((item, index) => (
        <Tooltip
          key={item.key}
          title={item.tooltip}
          placement={index === 0 ? 'topLeft' : 'top'}
          mouseLeaveDelay={0}
        >
          <span
            aria-label={item.tooltip}
            className={`inline-flex items-center gap-1.5 transition-opacity ${
              item.pulse ? 'animate-pulse' : ''
            } ${item.active ? '' : 'opacity-60'}`}
          >
            <span
              className="inline-flex shrink-0 items-center"
              style={{ color: item.iconColor }}
            >
              {item.icon}
            </span>
            <span
              className="font-mono font-semibold tabular-nums"
              style={{ color: item.countColor }}
            >
              {item.count}
            </span>
          </span>
        </Tooltip>
      ))}
    </div>
  );
});
