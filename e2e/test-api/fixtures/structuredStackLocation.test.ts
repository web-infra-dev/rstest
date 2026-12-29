import { fileURLToPath } from 'node:url';
import { expect, it } from '@rstest/core';

const previousPrepareStackTrace = Error.prepareStackTrace;
const testFilename = fileURLToPath(import.meta.url);

try {
  Error.prepareStackTrace = (_, frames) => frames;
  it('collects and passes with raw V8 CallSite array', () => {
    expect(1 + 1).toBe(2);
  });
} finally {
  Error.prepareStackTrace = previousPrepareStackTrace;
}

try {
  Error.prepareStackTrace = () => [
    {
      getFileName: () => testFilename,
      getLineNumber: () => 24,
      getColumnNumber: () => 3,
    },
  ];
  it('extracts location from structured CallSite frames', () => {
    expect(true).toBe(true);
  });
} finally {
  Error.prepareStackTrace = previousPrepareStackTrace;
}

try {
  Error.prepareStackTrace = () => {
    throw new Error('prepareStackTrace failed');
  };
  it('degrades gracefully when Error.prepareStackTrace throws', () => {
    expect(2 + 2).toBe(4);
  });
} finally {
  Error.prepareStackTrace = previousPrepareStackTrace;
}
