import type { ScreenshotComparison } from '@rstest/browser/protocol';
import { AlertCircle, Check, ChevronRight, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import stripAnsi from 'strip-ansi';
import type { TestErrors } from '../types';
import type { CaseInfo } from '../utils/constants';
import { ScreenshotPreview } from './ScreenshotPreview';

function DiffBlock({ diff }: { diff: string }) {
  const lines = stripAnsi(diff).split('\n');
  return (
    <div className="mt-2.5 overflow-hidden rounded-md border border-solid border-(--border) bg-(--background)">
      <div className="flex items-center justify-between border-0 border-b border-solid border-(--border) bg-(--surface) px-3 py-1.5 text-[11px] font-medium text-(--muted-foreground)">
        <span>Diff</span>
        <span className="flex items-center gap-2.5 font-mono text-[10.5px]">
          <span className="text-(--ds-red-900)">- Expected</span>
          <span className="text-(--ds-green-900)">+ Received</span>
        </span>
      </div>
      <pre className="m-0 overflow-x-auto py-2 font-mono text-[12px] leading-relaxed">
        {lines.map((line, index) => {
          const isRemoved = line.startsWith('-');
          const isAdded = line.startsWith('+');
          const lineClass = isRemoved
            ? 'bg-(--diff-del-bg) text-(--ds-red-900)'
            : isAdded
              ? 'bg-(--diff-add-bg) text-(--ds-green-900)'
              : 'text-(--muted-foreground)';
          return (
            <div
              key={index}
              className={`min-h-[1.5em] wrap-anywhere whitespace-pre-wrap px-3 ${lineClass}`}
            >
              {line || ' '}
            </div>
          );
        })}
      </pre>
    </div>
  );
}

function CopyErrorButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard failures in restricted contexts
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      title="Copy error"
      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1.5 font-[inherit] text-[11px] font-medium text-(--ds-red-900) opacity-80 transition-opacity hover:bg-(--ds-red-200) hover:opacity-100"
    >
      {copied ? (
        <Check size={12} strokeWidth={2} />
      ) : (
        <Copy size={12} strokeWidth={2} />
      )}
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

export function FailureDetails({
  comparisons,
  fileErrors,
  cases,
  selectedCase,
}: {
  comparisons?: ReadonlyMap<string, ScreenshotComparison>;
  fileErrors?: TestErrors;
  cases: CaseInfo[];
  selectedCase?: CaseInfo;
}) {
  const failures = cases.flatMap((test) =>
    test.status === 'failed' && test.errors?.length
      ? [
          {
            id: test.id,
            title: [...test.parentNames, test.name].join(' › '),
            errors: test.errors,
          },
        ]
      : [],
  );

  if (fileErrors?.length) {
    failures.unshift({ id: 'file', title: 'File error', errors: fileErrors });
  }
  if (!failures.length) return null;

  return (
    <section
      aria-label="Failure details"
      data-testid="failure-details"
      className="my-5 overflow-hidden rounded-lg border border-solid border-(--ds-red-300) bg-(--surface) text-(--foreground)"
    >
      {failures.map(({ id, title, errors }, failureIndex) => {
        const plainErrorText = errors
          .map((error) =>
            stripAnsi(
              [
                [error.name, error.message].filter(Boolean).join(': '),
                error.diff,
                error.stack,
              ]
                .filter(Boolean)
                .join('\n\n'),
            ),
          )
          .join('\n\n');

        return (
          <div
            key={id}
            className={
              failureIndex > 0
                ? 'border-0 border-t border-solid border-(--border)'
                : ''
            }
          >
            <div className="flex items-center justify-between gap-2 border-0 border-b border-solid border-(--border) bg-(--ds-red-100) px-4 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <AlertCircle
                  size={14}
                  strokeWidth={2}
                  className="shrink-0 text-(--ds-red-800)"
                />
                <h3 className="m-0 truncate text-[13px] font-semibold text-(--ds-red-900)">
                  {selectedCase?.id === id ? 'Error details' : title}
                </h3>
              </div>
              <CopyErrorButton text={plainErrorText} />
            </div>
            <div className="space-y-3 p-4">
              {errors.map((error, index) => {
                const images =
                  error.screenshotComparisonId &&
                  comparisons?.get(error.screenshotComparisonId);
                const message = stripAnsi(
                  [error.name, error.message].filter(Boolean).join(': '),
                );
                return (
                  <div
                    key={error.screenshotComparisonId ?? index}
                    className="text-xs"
                  >
                    {images ? (
                      <ScreenshotPreview images={images} message={message} />
                    ) : (
                      <pre className="m-0 overflow-x-auto rounded-md border border-solid border-(--border) bg-(--background) p-3 wrap-anywhere whitespace-pre-wrap font-mono text-[12px] leading-relaxed text-(--foreground)">
                        {message}
                      </pre>
                    )}
                    {error.diff && <DiffBlock diff={error.diff} />}
                    {error.stack && (
                      <details className="group mt-2.5 overflow-hidden rounded-md border border-solid border-(--border) bg-(--background) text-(--muted-foreground)">
                        <summary
                          data-testid="failure-stack-toggle"
                          className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-[12px] font-medium select-none transition-colors hover:bg-(--surface-hover) hover:text-(--foreground) [&::-webkit-details-marker]:hidden"
                        >
                          <ChevronRight
                            size={13}
                            strokeWidth={2.2}
                            className="shrink-0 transition-transform duration-150 group-open:rotate-90"
                          />
                          <span>Stack trace</span>
                        </summary>
                        <pre className="m-0 overflow-x-auto border-0 border-t border-solid border-(--border) p-3 wrap-anywhere whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed text-(--accents-6)">
                          {stripAnsi(error.stack)}
                        </pre>
                      </details>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </section>
  );
}
