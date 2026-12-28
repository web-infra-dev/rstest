let release: (() => void) | undefined;
let finish: () => void;

// Whichever file runs first owns both callbacks. Release them from the other
// file so the test does not depend on the sequencer or on IPC latency.
export function runInSharedWorker(): Promise<void> | void {
  if (!release) {
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    void pending.then(() => {
      setTimeout(() => {
        finish();
        throw new Error('LATE_EXCEPTION', {
          cause: new TypeError('LATE_CAUSE', { cause: () => {} }),
        });
      }, 0).unref();
      throw new Error('LATE_REJECTION', { cause: () => {} });
    });
    return;
  }

  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  release();
  return done;
}
