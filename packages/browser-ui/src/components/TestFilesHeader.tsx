import { Input, Tooltip } from 'antd';
import { ChevronRight, RotateCw, Search } from 'lucide-react';
import type React from 'react';
import type { StatusCounts } from './StatusGrid';
import { StatusGrid } from './StatusGrid';

type TestFilesHeaderProps = {
  filterText: string;
  onFilterChange: (value: string) => void;
  isAllExpanded: boolean;
  onToggleExpandAll: () => void;
  onRerun?: () => void;
  counts: StatusCounts;
  isRunning: boolean;
};

export const TestFilesHeader: React.FC<TestFilesHeaderProps> = ({
  filterText,
  onFilterChange,
  isAllExpanded,
  onToggleExpandAll,
  onRerun,
  counts,
  isRunning,
}) => {
  return (
    <div
      className="flex shrink-0 flex-col bg-(--surface)"
      data-testid="test-files-header"
    >
      <div className="flex h-[45px] shrink-0 items-center border-0 border-b border-solid border-(--border) px-2">
        <Input
          placeholder="Search tests..."
          prefix={
            <Search
              size={13}
              strokeWidth={2}
              className="text-(--muted-foreground)"
            />
          }
          value={filterText}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
            onFilterChange(e.target.value)
          }
          allowClear
          className="rstest-search-input rounded-md"
          data-testid="test-files-search"
        />
      </div>
      <div className="flex h-[31px] shrink-0 items-center justify-between gap-2 border-0 border-b border-solid border-(--border-subtle) pr-2 pl-[6px]">
        <div className="flex min-w-0 items-center">
          <Tooltip
            title={isAllExpanded ? 'Collapse all' : 'Expand all'}
            placement="topLeft"
            mouseLeaveDelay={0}
          >
            <button
              type="button"
              onClick={onToggleExpandAll}
              className="flex h-[20px] w-[18px] shrink-0 cursor-pointer items-center justify-center rounded-[4px] border-0 bg-transparent p-0 text-(--muted-foreground) transition-colors hover:bg-(--surface-hover) hover:text-(--foreground)"
              data-testid="test-files-toggle-expand"
              aria-label={isAllExpanded ? 'Collapse all' : 'Expand all'}
            >
              <ChevronRight
                size={13}
                strokeWidth={2.5}
                className={`transition-transform duration-150 ${isAllExpanded ? 'rotate-90' : ''}`}
              />
            </button>
          </Tooltip>
          <StatusGrid counts={counts} isRunning={isRunning} />
        </div>
        <Tooltip title="Re-run all tests" mouseLeaveDelay={0}>
          <button
            type="button"
            onClick={onRerun}
            disabled={!onRerun}
            className="flex h-[22px] w-[22px] shrink-0 cursor-pointer items-center justify-center rounded-[4px] border-0 bg-transparent p-0 text-(--muted-foreground) transition-colors hover:bg-(--surface-hover) hover:text-(--foreground) disabled:cursor-not-allowed disabled:opacity-40"
            data-testid="test-files-rerun-all"
            aria-label="Re-run all tests"
          >
            <RotateCw size={13} strokeWidth={2} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
};
