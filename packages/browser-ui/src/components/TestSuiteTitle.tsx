import { Tooltip } from 'antd';
import { RotateCw } from 'lucide-react';
import type React from 'react';
import { useStatusFlash } from '../hooks/useStatusFlash';
import type { CaseStatus } from '../utils/constants';
import { TreeActionButton } from './TreeActionButton';

type TestSuiteTitleProps = {
  icon: React.ReactNode;
  iconColor: string;
  status: CaseStatus;
  name: string;
  fullName: string;
  onRerun?: () => void;
};

const FLASH_STATUSES: CaseStatus[] = ['passed', 'failed', 'skipped'];

export const TestSuiteTitle: React.FC<TestSuiteTitleProps> = ({
  icon,
  iconColor,
  status,
  name,
  fullName,
  onRerun,
}) => {
  const flashKey = useStatusFlash(status, FLASH_STATUSES);

  return (
    <div
      className="flex w-full min-w-0 items-center gap-1.5"
      data-testid="test-suite-title"
      data-test-suite={fullName}
    >
      {icon && (
        <span
          key={flashKey}
          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center ${flashKey > 0 ? 'status-icon-flash' : ''}`}
          style={{ color: iconColor }}
        >
          {icon}
        </span>
      )}
      <Tooltip title={name} mouseEnterDelay={0.5} mouseLeaveDelay={0}>
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium tracking-tight text-(--foreground)">
          {name}
        </span>
      </Tooltip>
      <div className="rstest-tree-actions flex shrink-0 items-center">
        <TreeActionButton
          title="Re-run this suite"
          testId="test-suite-rerun"
          icon={<RotateCw size={12} strokeWidth={2} />}
          disabled={!onRerun}
          onClick={onRerun}
        />
      </div>
    </div>
  );
};
