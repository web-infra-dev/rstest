import { useEffect, useRef, useState } from 'react';

export function useStatusFlash<T>(
  status: T,
  flashStatuses: readonly T[],
): number {
  const prevStatusRef = useRef<T | null>(null);
  const [flashKey, setFlashKey] = useState(0);

  const shouldFlash = flashStatuses.includes(status);

  useEffect(() => {
    if (
      shouldFlash &&
      prevStatusRef.current !== null &&
      prevStatusRef.current !== status
    ) {
      setFlashKey((k) => k + 1);
    }
    prevStatusRef.current = status;
  }, [status, shouldFlash]);

  return flashKey;
}
