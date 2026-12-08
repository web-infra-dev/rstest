import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
} from '@rstest/core';

beforeAll(() => {
  console.log('[hook] beforeAll');
});

afterAll(() => {
  console.log('[hook] afterAll');
});

beforeEach(() => {
  console.log('[hook] beforeEach');
});

afterEach(() => {
  console.log('[hook] afterEach');
});

it.only('focused with retry and repeats', { retry: 2, repeats: 2 }, () => {
  console.log('[body] focused');
  expect(1 + 1).toBe(2);
});

it.only.fails('focused fails modifier', () => {
  console.log('[body] focused fails');
  expect(1 + 1).toBe(1);
});

it('other test', () => {
  console.log('[body] other');
  expect(1 + 1).toBe(2);
});
