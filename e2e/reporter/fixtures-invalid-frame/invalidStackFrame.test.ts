import { it } from '@rstest/core';

it('handles a directory path stack frame', () => {
  const err = new Error('directory frame boom');
  const dir = process.cwd();
  err.stack = `Error: directory frame boom\n    at dirFrame (${dir}:1:1)`;
  throw err;
});

it('handles a file-prefixed relative path stack frame', () => {
  const err = new Error('relative file prefix boom');
  err.stack =
    'Error: relative file prefix boom\n    at relFrame (file-helper.test.ts:1:1)';
  throw err;
});

it('handles a malformed file URL stack frame', () => {
  const err = new Error('malformed file url boom');
  err.stack =
    'Error: malformed file url boom\n    at urlFrame (file://[::1:1:1)';
  throw err;
});
