import { Tooltip } from 'antd';
import { RotateCw, SquareArrowOutUpRight } from 'lucide-react';
import type React from 'react';
import { useStatusFlash } from '../hooks/useStatusFlash';
import { splitRelativePath } from '../utils';
import type { TestStatus } from '../utils/constants';
import { TreeActionButton } from './TreeActionButton';

type TestFileTitleProps = {
  icon: React.ReactNode;
  iconColor: string;
  status: TestStatus;
  relativePath: string;
  filePath: string;
  onOpen: () => void;
  onRerun?: () => void;
};

const FLASH_STATUSES: TestStatus[] = ['passed', 'failed', 'skipped'];

export const TestFileTitle: React.FC<TestFileTitleProps> = ({
  icon,
  iconColor,
  status,
  relativePath,
  filePath,
  onOpen,
  onRerun,
}) => {
  const flashKey = useStatusFlash(status, FLASH_STATUSES);
  const { dir, name } = splitRelativePath(relativePath);

  return (
    <div
      className="flex w-full min-w-0 items-center gap-1.5"
      data-testid="test-file-title"
      data-test-file={filePath}
      data-test-status={status}
    >
      <span
        key={flashKey}
        className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center ${flashKey > 0 ? 'status-icon-flash' : ''}`}
        style={{ color: iconColor }}
      >
        {icon}
      </span>
      <Tooltip
        title={relativePath}
        styles={{
          container: {
            whiteSpace: 'nowrap',
            maxWidth: 'none',
          },
        }}
        mouseEnterDelay={0.5}
        mouseLeaveDelay={0}
      >
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] tracking-tight">
          {dir && <span className="text-(--muted-foreground)">{dir}/</span>}
          <span className="font-medium text-(--foreground)">{name}</span>
        </span>
      </Tooltip>
      <div className="rstest-tree-actions flex shrink-0 items-center gap-0.5">
        <TreeActionButton
          title="Open in editor"
          testId="test-file-open-editor"
          icon={<SquareArrowOutUpRight size={12} strokeWidth={2} />}
          onClick={onOpen}
        />
        <TreeActionButton
          title="Re-run this file"
          testId="test-file-rerun"
          icon={<RotateCw size={12} strokeWidth={2} />}
          disabled={!onRerun}
          onClick={onRerun}
        />
      </div>
    </div>
  );
};
