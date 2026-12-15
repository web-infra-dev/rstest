import { App, Button, Tooltip } from 'antd';
import type { GlobalToken } from 'antd/es/theme/interface';
import {
  Copy,
  FileCode,
  ListChecks,
  Monitor,
  SquareArrowOutUpRight,
} from 'lucide-react';
import React from 'react';
import { openInEditor, toRelativePath } from '../utils';
import { STATUS_META, type TestStatus } from '../utils/constants';
import type { ViewportSelection } from '../utils/viewport';
import { ViewportSelector } from './ViewportSelector';

type PreviewHeaderProps = {
  token: GlobalToken;
  activeFile?: string;
  rootPath?: string;
  status?: TestStatus;
  view: 'results' | 'preview';
  running: boolean;
  hasFiles: boolean;
  onViewChange: (view: 'results' | 'preview') => void;
  viewport?: ViewportSelection;
  onViewportChange?: (next: ViewportSelection) => void;
};

// Map internal status to Geist color scale name
const STATUS_COLOR_KEY: Partial<Record<TestStatus, string>> = {
  passed: 'green',
  failed: 'red',
  running: 'amber',
  skipped: 'gray',
};

export const PreviewHeader: React.FC<PreviewHeaderProps> = ({
  token,
  activeFile,
  rootPath,
  status,
  view,
  running,
  hasFiles,
  onViewChange,
  viewport,
  onViewportChange,
}) => {
  const { message } = App.useApp();
  const meta = status ? STATUS_META[status] : undefined;
  const relativePath = activeFile ? toRelativePath(activeFile, rootPath) : '';
  const pathParts = relativePath.split('/');
  const fileName = pathParts.pop();
  const dirPath = pathParts.join('/');

  const handleCopy = async () => {
    if (relativePath) {
      await navigator.clipboard.writeText(relativePath);
      message.success('relative path copied');
    }
  };

  const colorKey = status ? STATUS_COLOR_KEY[status] : undefined;

  return (
    <>
      <div
        className="flex h-[48px] items-center justify-between px-4"
        data-testid="preview-header"
        style={{
          background: token.colorBgContainer,
          borderBottom: `1px solid ${token.colorBorder}`,
        }}
      >
        <div className="flex items-center gap-2 overflow-hidden">
          <FileCode
            size={16}
            strokeWidth={2}
            className="shrink-0 text-(--accents-7)"
          />
          <div className="flex items-center gap-1.5 overflow-hidden">
            {dirPath && (
              <>
                <span
                  className="text-[12px] font-mono tracking-tight text-(--accents-5) truncate max-w-[400px] hover:text-(--accents-6) transition-colors cursor-default"
                  title={dirPath}
                >
                  {dirPath}
                </span>
                <span className="text-(--accents-3) font-light select-none shrink-0">
                  /
                </span>
              </>
            )}
            {fileName ? (
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="text-[12px] font-mono font-semibold tracking-tight text-foreground">
                  {fileName}
                </span>
                {activeFile && (
                  <div className="flex items-center">
                    <Tooltip title="Copy relative path" mouseLeaveDelay={0}>
                      <Button
                        type="text"
                        size="small"
                        className="flex ml-1 h-5 w-5 items-center justify-center rounded-md p-0 text-(--accents-4) hover:text-foreground hover:bg-(--accents-1) transition-all"
                        style={{ color: token.colorTextDescription }}
                        data-testid="preview-copy-path"
                        icon={<Copy size={12} strokeWidth={2.5} />}
                        onClick={handleCopy}
                      />
                    </Tooltip>
                    <Tooltip title="Open in Editor" mouseLeaveDelay={0}>
                      <Button
                        type="text"
                        size="small"
                        className="flex h-5 w-5 items-center justify-center rounded-md p-0 text-(--accents-4) hover:text-foreground hover:bg-(--accents-1) transition-all"
                        data-testid="preview-open-editor"
                        icon={
                          <SquareArrowOutUpRight size={12} strokeWidth={2.5} />
                        }
                        onClick={() => openInEditor(activeFile)}
                        style={{ color: token.colorTextDescription }}
                      />
                    </Tooltip>
                  </div>
                )}
              </div>
            ) : (
              <span className="text-[13px] tracking-tight text-(--accents-4) shrink-0">
                Run results
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {meta && colorKey && (
            <div
              className="flex items-center rounded-md px-2 py-0.5 text-[10px] font-semibold tracking-wider transition-colors shrink-0"
              style={{
                backgroundColor: `var(--ds-${colorKey}-100)`,
                color: `var(--ds-${colorKey}-900)`,
                border: `1px solid var(--ds-${colorKey}-300)`,
              }}
            >
              {meta.label.toUpperCase()}
            </div>
          )}
        </div>
      </div>
      <div className="flex min-h-10 shrink-0 items-stretch justify-between gap-3 border-0 border-b border-solid border-(--border) bg-(--muted) px-4">
        <div
          role="group"
          aria-label="View"
          className="flex items-stretch gap-4"
        >
          {(['results', 'preview'] as const).map((item) => (
            <button
              type="button"
              key={item}
              aria-pressed={view === item}
              disabled={running || !hasFiles}
              data-testid={`view-${item}`}
              onClick={() => onViewChange(item)}
              className="inline-flex cursor-pointer items-center gap-1.5 border-0 border-b-2 border-solid border-transparent bg-transparent px-0.5 font-[inherit] text-xs font-medium text-(--muted-foreground) hover:text-(--foreground) aria-pressed:border-(--foreground) aria-pressed:text-(--foreground)"
            >
              {item === 'results' ? (
                <ListChecks size={14} />
              ) : (
                <Monitor size={14} />
              )}
              {item === 'results' ? 'Results' : 'Preview'}
            </button>
          ))}
        </div>
        <div className="flex items-center">
          {viewport && onViewportChange && (
            <ViewportSelector
              token={token}
              value={viewport}
              onChange={onViewportChange}
            />
          )}
        </div>
      </div>
    </>
  );
};
