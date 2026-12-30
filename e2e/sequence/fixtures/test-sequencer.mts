import type { TestSequencer } from '@rstest/core';

export default (async (paths) => {
  if (process.env.SEQ_DROP === '1') {
    return paths.slice(1);
  }
  return paths.sort((a, b) => a.localeCompare(b));
}) satisfies TestSequencer;
