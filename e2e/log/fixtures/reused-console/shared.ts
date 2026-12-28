import { setImmediate } from 'node:timers/promises';
import { expect, test } from '@rstest/core';

let previous: WeakRef<Console> | undefined;

export function checkConsole() {
  test('uses the current file console', async () => {
    if (previous) {
      for (let i = 0; i < 5; i++) {
        await setImmediate();
        globalThis.gc!();
      }
      expect(previous.deref()).toBeUndefined();
      console.log('LOG_FROM_SHARED_MODULE');
    }
    expect(console).toBe(globalThis.console);
    previous = new WeakRef(console);
  });
}
