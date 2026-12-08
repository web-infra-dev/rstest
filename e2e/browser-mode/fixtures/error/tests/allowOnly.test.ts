import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from '@rstest/core';

const logs: string[] = [];

beforeAll(() => {
  logs.push('beforeAll');
  console.log('[browser-hook] beforeAll');
});

beforeEach(() => {
  logs.push('beforeEach');
  console.log('[browser-hook] beforeEach');
});

afterAll(() => {
  console.log(`[browser-logs] ${logs.join(',')}`);
});

it.only('focused browser test', () => {
  logs.push('focused');
  console.log('[browser-body] focused');
  expect(1 + 1).toBe(2);
});

it.only.fails('focused failing browser test', () => {
  logs.push('focused-fails');
  console.log('[browser-body] focused-fails');
  expect(1 + 1).toBe(1);
});

describe.only('focused browser suite', () => {
  it('child browser test', () => {
    logs.push('suite-child');
    console.log('[browser-body] suite-child');
    expect(true).toBe(true);
  });
});

it('other browser test', () => {
  logs.push('other');
  console.log('[browser-body] other');
  expect(1 + 1).toBe(2);
});
