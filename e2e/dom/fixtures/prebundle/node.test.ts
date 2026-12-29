import fs from 'node:fs';
import { expect, it } from '@rstest/core';

it('runs in a pure Node environment before sibling DOM prebundle builds finish', () => {
  expect(typeof document).toBe('undefined');
  if (process.env.PREBUNDLE_WAIT_MARKER) {
    fs.writeFileSync(process.env.PREBUNDLE_WAIT_MARKER, 'started');
  }
});
