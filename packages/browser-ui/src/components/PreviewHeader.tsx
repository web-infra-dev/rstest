import { App, Button, Tooltip } from 'antd';
import type { GlobalToken } from 'antd/es/theme/interface';
import {
  Copy,
  FileCode,
  ListChecks,
  Monitor,
  SquareArrowOutUpRight,
} from 'lucide-react';
import type React from 'react';
import { openInEditor, splitRelativePath, toRelativePath } from '../utils';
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
  const { dir: dirPath, name: fileName } = splitRelativePath(relativePath);

  const handleCopy = async () => {
    if (relativePath) {
      await navigator.clipboard.writeText(relativePath);
      message.success('Relative path copied');
    }
  };

  const colorKey = status ? STATUS_COLOR_KEY[status] : undefined;

  return (
    <>
      <div
        className="flex h-[44px] shrink-0 items-center justify-between gap-3 border-0 border-b border-solid border-(--border) bg-(--surface) px-4"
        data-testid="preview-header"
      >
        <div className="flex min-w-0 items-center gap-2 overflow-hidden">
          <FileCode
            size={15}
            strokeWidth={2}
            className="shrink-0 text-(--muted-foreground)"
          />
          <div className="flex min-w-0 items-center gap-1 overflow-hidden">
            {dirPath && (
              <>
                <span
                  className="max-w-[360px] cursor-default truncate font-mono text-[12px] tracking-tight text-(--muted-foreground)"
                  title={dirPath}
                >
                  {dirPath}
                </span>
                <span className="shrink-0 select-none text-(--accents-4)">
                  /
                </span>
              </>
            )}
            {fileName ? (
              <div className="flex shrink-0 items-center gap-1">
                <span className="font-mono text-[12px] font-semibold tracking-tight text-(--foreground)">
                  {fileName}
                </span>
                {activeFile && (
                  <div className="ml-1 flex items-center gap-0.5">
                    <Tooltip title="Copy relative path" mouseLeaveDelay={0}>
                      <Button
                        type="text"
                        size="small"
                        className="flex h-6 w-6 items-center justify-center rounded-md p-0"
                        style={{ color: token.colorTextDescription }}
                        data-testid="preview-copy-path"
                        icon={<Copy size={12} strokeWidth={2} />}
                        onClick={handleCopy}
                      />
                    </Tooltip>
                    <Tooltip title="Open in Editor" mouseLeaveDelay={0}>
                      <Button
                        type="text"
                        size="small"
                        className="flex h-6 w-6 items-center justify-center rounded-md p-0"
                        data-testid="preview-open-editor"
                        icon={
                          <SquareArrowOutUpRight size={12} strokeWidth={2} />
                        }
                        onClick={() => openInEditor(activeFile)}
                        style={{ color: token.colorTextDescription }}
                      />
                    </Tooltip>
                  </div>
                )}
              </div>
            ) : (
              <span className="shrink-0 text-[12.5px] font-medium tracking-tight text-(--muted-foreground)">
                Run results
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {meta && colorKey && (
            <span
              className="inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-md border border-solid px-2 text-[11px] font-medium leading-none"
              style={{
                backgroundColor: `var(--ds-${colorKey}-100)`,
                color: `var(--ds-${colorKey}-900)`,
                borderColor: `var(--ds-${colorKey}-300)`,
              }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: `var(--ds-${colorKey}-700)` }}
              />
              {meta.label}
            </span>
          )}
        </div>
      </div>

      <div className="flex h-[45px] shrink-0 items-center justify-between gap-3 border-0 border-b border-solid border-(--border) bg-(--surface) px-4">
        <div
          role="group"
          aria-label="View"
          className="inline-flex items-center gap-0.5 rounded-lg border border-solid border-(--border) bg-(--muted) p-0.5"
        >
          {(['results', 'preview'] as const).map((item) => (
            <button
              type="button"
              key={item}
              aria-pressed={view === item}
              disabled={running || !hasFiles}
              data-testid={`view-${item}`}
              onClick={() => onViewChange(item)}
              className="inline-flex h-[22px] cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2.5 font-[inherit] text-[12px] font-medium text-(--muted-foreground) transition-colors hover:text-(--foreground) disabled:cursor-not-allowed disabled:opacity-50 aria-pressed:bg-(--background) aria-pressed:text-(--foreground) aria-pressed:shadow-xs"
            >
              {item === 'results' ? (
                <ListChecks size={13} strokeWidth={2} />
              ) : (
                <Monitor size={13} strokeWidth={2} />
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
