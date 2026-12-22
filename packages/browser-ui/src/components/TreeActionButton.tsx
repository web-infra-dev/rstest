import { Tooltip } from 'antd';
import type React from 'react';

type TreeActionButtonProps = {
  title: string;
  testId: string;
  icon: React.ReactNode;
  disabled?: boolean;
  onClick?: () => void;
};

export const TreeActionButton: React.FC<TreeActionButtonProps> = ({
  title,
  testId,
  icon,
  disabled,
  onClick,
}) => (
  <Tooltip title={title} mouseLeaveDelay={0}>
    <button
      type="button"
      aria-label={title}
      disabled={disabled}
      onClick={(e: React.MouseEvent) => {
        e.stopPropagation();
        onClick?.();
      }}
      className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[4px] border-0 bg-transparent p-0 text-(--muted-foreground) transition-colors hover:bg-(--surface-hover) hover:text-(--foreground) disabled:cursor-not-allowed disabled:opacity-40"
      data-testid={testId}
    >
      {icon}
    </button>
  </Tooltip>
);
