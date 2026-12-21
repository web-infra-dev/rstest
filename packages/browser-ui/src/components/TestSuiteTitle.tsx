import { Button, Tooltip } from 'antd';
import { RotateCw } from 'lucide-react';
import React from 'react';
import { useStatusFlash } from '../hooks/useStatusFlash';
import type { CaseStatus } from '../utils/constants';

type TestSuiteTitleProps = {
  icon: React.ReactNode;
  iconColor: string;
  status: CaseStatus;
  name: string;
  fullName: string;
  onRerun?: () => void;
  buttonTextColor: string;
};

/** Statuses that trigger a flash animation on icon change */
const FLASH_STATUSES: CaseStatus[] = ['passed', 'failed', 'skipped'];

export const TestSuiteTitle: React.FC<TestSuiteTitleProps> = ({
  icon,
  iconColor,
  status,
  name,
  fullName,
  onRerun,
  buttonTextColor,
}) => {
  const flashKey = useStatusFlash(status, FLASH_STATUSES);

  return (
    <div
      className="group grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2"
      data-testid="test-suite-title"
      data-test-suite={fullName}
    >
      {icon && (
        <span
          key={flashKey}
          className={`flex w-[16px] shrink-0 items-center justify-center ${flashKey > 0 ? 'status-icon-flash' : ''}`}
          style={{ color: iconColor }}
        >
          {icon}
        </span>
      )}
      <Tooltip title={name} mouseLeaveDelay={0}>
        <span className="truncate text-[13px] font-medium tracking-tight opacity-80">
          {name}
        </span>
      </Tooltip>
      <div className="opacity-0 transition-opacity duration-200 group-hover:opacity-100">
        <Tooltip title="Re-run this suite" mouseLeaveDelay={0}>
          <Button
            type="text"
            size="small"
            icon={<RotateCw size={14} strokeWidth={2.5} />}
            disabled={!onRerun}
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              onRerun?.();
            }}
            className="inline-flex h-5 w-5 items-center justify-center p-0"
            data-testid="test-suite-rerun"
            style={{ color: buttonTextColor }}
          />
        </Tooltip>
      </div>
    </div>
  );
};
