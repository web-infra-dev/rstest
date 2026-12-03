import { expect } from '@rstest/core';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace jest {
    interface Matchers<R> {
      toBeCustom(): R;
    }
  }
}

expect(true).toBeCustom();
