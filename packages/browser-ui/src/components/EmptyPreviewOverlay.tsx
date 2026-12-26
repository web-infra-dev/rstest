import type React from 'react';

type EmptyPreviewOverlayProps = {
  message: string;
};

export const EmptyPreviewOverlay: React.FC<EmptyPreviewOverlayProps> = ({
  message,
}) => {
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-(--background)">
      <span className="rounded-lg border border-solid border-(--border) bg-(--surface) px-4 py-2 text-[12.5px] text-(--muted-foreground)">
        {message}
      </span>
    </div>
  );
};
