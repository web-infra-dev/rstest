import type { ScreenshotComparison } from '@rstest/browser/protocol';
import { ChevronRight } from 'lucide-react';
import { useRef, useState } from 'react';

export function ScreenshotPreview({
  images,
  message,
}: {
  images: ScreenshotComparison;
  message: string;
}) {
  const [highlight, setHighlight] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [enlarged, setEnlarged] = useState<{ label: string; png: string }>();
  const [summary, ...details] = message.split('\n');
  const diffLabel = images.sharedSize ? 'Pixel diff' : 'Comparison image';

  function openImage(label: string, png: string) {
    setEnlarged({ label, png });
    dialog.current?.showModal();
  }

  return (
    <>
      <pre className="m-0 overflow-x-auto rounded-md border border-solid border-(--border) bg-(--background) p-3 wrap-anywhere whitespace-pre-wrap font-mono text-[12px] leading-relaxed text-(--foreground)">
        {summary}
      </pre>
      <div
        role="region"
        aria-label="Screenshot comparison"
        data-testid="screenshot-comparison"
        tabIndex={0}
        className="my-3 max-h-[min(55vh,34rem)] overflow-auto rounded-md border border-solid border-(--border) bg-(--background) px-3 pb-3 focus-visible:outline-(--ds-blue-700)"
      >
        <div className="sticky top-0 z-1 mb-2.5 grid grid-cols-2 items-center gap-x-3 border-0 border-b border-solid border-(--border) bg-(--background) py-2">
          <span className="text-[11.5px] font-semibold text-(--foreground)">
            Expected
          </span>
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span className="text-[11.5px] font-semibold text-(--foreground)">
              Actual
            </span>
            {images.regions && (
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-(--muted-foreground) hover:text-(--foreground)">
                <input
                  type="checkbox"
                  checked={highlight}
                  onChange={(event) => setHighlight(event.target.checked)}
                  data-testid="screenshot-highlight-differences"
                  className="m-0 cursor-pointer accent-(--ds-blue-700)"
                />
                Highlight changes
              </label>
            )}
          </div>
        </div>
        <div className="grid grid-cols-2 items-start gap-x-3">
          {[
            {
              label: 'Expected',
              original: images.reference,
              preview: images.reference,
            },
            {
              label: 'Actual',
              original: images.actual,
              preview: (highlight && images.regions) || images.actual,
            },
          ].map(({ label, original, preview }) => (
            <button
              key={label}
              type="button"
              aria-label={`Open ${label.toLowerCase()} screenshot at original size`}
              data-testid={`screenshot-open-${label.toLowerCase()}`}
              onClick={() => openImage(label, original)}
              className="rstest-checkerboard flex w-full min-w-0 cursor-zoom-in justify-center overflow-hidden rounded-md border border-solid border-(--border) p-1.5 transition-colors hover:border-(--accents-4) focus-visible:outline-(--ds-blue-700)"
            >
              <img
                src={`data:image/png;base64,${preview}`}
                alt={`${label} screenshot`}
                className="block h-auto min-w-0 max-w-full self-start"
              />
            </button>
          ))}
        </div>
      </div>
      <details className="group mt-2.5 overflow-hidden rounded-md border border-solid border-(--border) bg-(--background) text-(--muted-foreground)">
        <summary
          data-testid="screenshot-details-toggle"
          className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-[12px] font-medium select-none transition-colors hover:bg-(--surface-hover) hover:text-(--foreground) [&::-webkit-details-marker]:hidden"
        >
          <ChevronRight
            size={13}
            strokeWidth={2.2}
            className="shrink-0 transition-transform duration-150 group-open:rotate-90"
          />
          <span>Snapshot details</span>
        </summary>
        <div className="space-y-2 border-0 border-t border-solid border-(--border) p-3">
          <button
            type="button"
            data-testid="screenshot-open-diff"
            className="cursor-pointer rounded-md border border-solid border-(--border) bg-(--surface) px-2.5 py-1 font-[inherit] text-[11.5px] font-medium text-(--ds-blue-700) transition-colors hover:bg-(--surface-hover)"
            onClick={() => openImage(diffLabel, images.diff)}
          >
            View {diffLabel.toLowerCase()}
          </button>
          {details.length > 0 && (
            <pre className="m-0 overflow-x-auto rounded-md border border-solid border-(--border) bg-(--surface) p-3 wrap-anywhere whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed text-(--accents-6)">
              {details.join('\n')}
            </pre>
          )}
        </div>
      </details>
      <dialog
        ref={dialog}
        aria-label={enlarged?.label}
        onClose={() => setEnlarged(undefined)}
        className="m-auto max-h-[92vh] max-w-[94vw] overflow-hidden rounded-lg border border-solid border-(--border) bg-(--surface) p-0 text-(--foreground) shadow-2xl backdrop:backdrop-brightness-50"
      >
        <div className="flex items-center justify-between gap-6 border-0 border-b border-solid border-(--border) bg-(--surface) px-3.5 py-2.5 text-[13px]">
          <strong className="font-semibold">{enlarged?.label}</strong>
          <form method="dialog" className="m-0">
            <button
              type="submit"
              data-testid="screenshot-close-image"
              className="cursor-pointer rounded-md border border-solid border-(--border) bg-(--background) px-2.5 py-1 text-[11.5px] font-medium text-(--foreground) transition-colors hover:bg-(--surface-hover)"
            >
              Close
            </button>
          </form>
        </div>
        {enlarged && (
          <div className="rstest-checkerboard max-h-[80vh] overflow-auto p-3">
            <img
              src={`data:image/png;base64,${enlarged.png}`}
              alt={enlarged.label}
              className="block max-w-none"
            />
          </div>
        )}
      </dialog>
    </>
  );
}
