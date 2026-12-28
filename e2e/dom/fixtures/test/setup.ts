import { afterEach, expect } from '@rstest/core';
import * as jestDomMatchers from '@testing-library/jest-dom/matchers';
import { cleanup } from '@testing-library/react';

expect.extend(jestDomMatchers);

// Under `isolate: false` one DOM is shared by every file in a worker. Unmount
// what `render` appended so the next file's `getByText` sees a single match.
afterEach(cleanup);

if (process.env.RSTEST_CHECK_WINDOW_CLEANUP) {
  const key = Symbol.for('rstest.previousDocumentElement');
  const previous: HTMLElement | undefined = Reflect.get(process, key);
  if (previous) {
    Reflect.deleteProperty(process, key);
    expect(previous.isConnected).toBe(false);
    console.log('PREVIOUS_WINDOW_CLOSED');
  } else {
    Reflect.set(process, key, document.documentElement);
  }
}
