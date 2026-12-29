import { afterEach, beforeEach, it } from '@rstest/core';

const previousPrepareStackTrace = Error.prepareStackTrace;

beforeEach(() => {
  Error.prepareStackTrace = (_, frames) => frames;
});

afterEach(() => {
  Error.prepareStackTrace = previousPrepareStackTrace;
});

it('times out cleanly with structured Error.prepareStackTrace', () => {
  return new Promise(() => {});
}, 30);

it('times out cleanly with throwing Error.prepareStackTrace', () => {
  Error.prepareStackTrace = () => {
    throw new Error('prepareStackTrace failed');
  };
  return new Promise(() => {});
}, 30);
