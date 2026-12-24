/**
 * This method is modified based on source found in
 * https://github.com/vitest-dev/vitest/blob/9a1b50122359123ad7f5999b85ee2f314d91e83d/packages/vitest/src/types/global.ts
 *
 * MIT License
 *
 * Copyright (c) 2021-Present VoidZero Inc. and Vitest contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 */
import type {
  Tester,
  Assertion as VitestAssertion,
  ExpectStatic as VitestExpectStatic,
  MatcherState as VitestMatcherState,
} from '@vitest/expect';
import type { addSerializer, SnapshotState } from '@vitest/snapshot';
import type { ExpectPollConfig } from './config';
import type { MockInstance } from './mock';

type SnapshotMatcher<T> = {
  <U extends { [P in keyof T]: any }>(
    properties: Partial<U>,
    hint?: string,
  ): void;
  (hint?: string): void;
};

export interface DiffSnapshotOptions {
  /** Show unchanged lines outside the context of each change. @default false */
  expand?: boolean;
  /** Number of unchanged lines around each change when collapsed. @default 5 */
  contextLines?: number;
  /** Label for the original value. @default 'First value' */
  aAnnotation?: string;
  /** Label for the updated value. @default 'Second value' */
  bAnnotation?: string;
  /** Omit line numbers from collapsed diff headers. @default false */
  stablePatchmarks?: boolean;
}

type InlineSnapshotMatcher<T> = {
  <U extends { [P in keyof T]: any }>(
    properties: Partial<U>,
    snapshot?: string,
    hint?: string,
  ): void;
  (snapshot?: string, hint?: string): void;
};

type ExpectPollOptions = ExpectPollConfig & {
  message?: string;
};

type AssertionChainKeys = {
  [K in keyof VitestAssertion]: VitestAssertion[K] extends VitestAssertion
    ? K
    : never;
}[keyof VitestAssertion];

type CallOrderKeys =
  | 'toHaveBeenCalledBefore'
  | 'toHaveBeenCalledAfter'
  | 'calledBefore'
  | 'calledAfter';

type VitestAssertionBase<T> = Omit<
  VitestAssertion<T>,
  AssertionChainKeys | CallOrderKeys | 'resolves' | 'rejects'
> & {
  [K in AssertionChainKeys]: Assertion<T>;
};

type Promisify<O> = {
  [K in keyof O]: O[K] extends (...args: infer A) => infer R
    ? Promisify<O[K]> &
        ((...args: A) => R extends Promise<any> ? R : Promise<R>)
    : O[K];
};

// Keep chain properties pointing back to the public alias so `expect(p).resolves`,
// `expect.poll(...)`, and their `.not` / Chai chains stay opaque during declaration
// emit instead of expanding `Assertion` past TypeScript's serialization limit
// (TS7056) or leaking internal `@vitest/expect` symbols (TS4023).
export type PromisifyAssertion<T> = Omit<
  Promisify<Assertion<T>>,
  AssertionChainKeys | 'resolves' | 'rejects'
> & {
  [K in AssertionChainKeys | 'resolves' | 'rejects']: PromisifyAssertion<T>;
} & ((type: string, message?: string) => Promise<Assertion<any>>);

export type ExpectPollUnsupportedMatchers =
  | 'matchSnapshot'
  | 'toMatchSnapshot'
  | 'toMatchDiffSnapshot'
  | 'toMatchInlineSnapshot'
  | 'toThrowErrorMatchingSnapshot'
  | 'toThrowErrorMatchingInlineSnapshot'
  | 'throws'
  | 'Throw'
  | 'throw'
  | 'toThrow'
  | 'toThrowError';

export type ExpectPollAssertion<T> = Omit<
  PromisifyAssertion<Awaited<T>>,
  | keyof Chai.LanguageChains
  | 'not'
  | 'rejects'
  | 'resolves'
  | ExpectPollUnsupportedMatchers
> & {
  [K in keyof Chai.LanguageChains | 'not']: ExpectPollAssertion<T>;
};

// Structural supertype of both Rstest's `MockInstance` and `@vitest/spy`'s
// internal `MockInstance`: keeps `ExpectStatic` assignable to `@vitest/expect`'s
// `getState`/`setState` without leaking unexported `MockInstance_2` during
// consumer declaration emit.
type CallOrderMock =
  | MockInstance
  | {
      getMockName: () => string;
      mock: { invocationCallOrder: number[] };
    };

type CallOrderMatcher = (
  mock: CallOrderMock,
  failIfNoFirstInvocation?: boolean,
) => void;

type VitestExpectProperties = {
  [K in keyof VitestExpectStatic]: VitestExpectStatic[K];
};

export interface Assertion<T = any> extends VitestAssertionBase<T> {
  (type: string, message?: string): Assertion<any>;

  toHaveBeenCalledBefore: CallOrderMatcher;
  toHaveBeenCalledAfter: CallOrderMatcher;
  calledBefore: CallOrderMatcher;
  calledAfter: CallOrderMatcher;

  /** Alias for `toMatchSnapshot`. */
  matchSnapshot: SnapshotMatcher<T>;
  /** Compares the value with a saved snapshot. A trailing `hint` labels its key. */
  toMatchSnapshot: SnapshotMatcher<T>;
  /**
   * Compares the diff from the received value to `after` with a saved snapshot.
   * Use `toMatchSnapshot` to capture the complete result instead.
   *
   * @param after - Value after the operation.
   * @param options - Diff labels, context lines, and formatting.
   * @param hint - Optional name appended to the test name in the snapshot key.
   *
   * @example
   * expect('draft').toMatchDiffSnapshot('published', {}, 'status');
   */
  toMatchDiffSnapshot: (
    after: unknown,
    options?: DiffSnapshotOptions,
    hint?: string,
  ) => void;
  /** Compares the value with an inline snapshot. A trailing `hint` labels mismatches. */
  toMatchInlineSnapshot: InlineSnapshotMatcher<T>;

  /**
   * Checks that an error thrown by a function matches a previously recorded snapshot.
   *
   * @param hint - Optional name appended to the test name in the snapshot key.
   *
   * @example
   * expect(functionWithError).toThrowErrorMatchingSnapshot();
   */
  toThrowErrorMatchingSnapshot: (hint?: string) => void;

  /**
   * Checks that an error thrown by a function matches an inline snapshot within the test file.
   * Useful for keeping snapshots close to the test code.
   *
   * @param snapshot - Optional inline snapshot string to match.
   * @param hint - Optional label shown when the snapshot mismatches.
   *
   * @example
   * const throwError = () => { throw new Error('Error occurred') };
   * expect(throwError).toThrowErrorMatchingInlineSnapshot(`"Error occurred"`);
   */
  toThrowErrorMatchingInlineSnapshot: (
    snapshot?: string,
    hint?: string,
  ) => void;

  /**
   * Compares the received value to a snapshot saved in a specified file.
   * Useful for cases where snapshot content is large or needs to be shared across tests.
   *
   * @param filepath - Path to the snapshot file.
   * @param hint - Optional label shown when the snapshot mismatches.
   *
   * @example
   * await expect(largeData).toMatchFileSnapshot('path/to/snapshot.json');
   */
  toMatchFileSnapshot: (filepath: string, hint?: string) => Promise<void>;

  /**
   * Verifies that a promise resolves.
   *
   * @example
   * await expect(someAsyncFunc).resolves.toBe(42);
   */
  resolves: PromisifyAssertion<T>;
  /**
   * Verifies that a promise rejects.
   *
   * @example
   * await expect(someAsyncFunc).rejects.toThrow('error');
   */
  rejects: PromisifyAssertion<T>;
}

export type { AsymmetricMatchersContaining, Matchers } from '@vitest/expect';

export interface ExpectStatic extends VitestExpectProperties {
  <T>(actual: T, message?: string): Assertion<T>;
  unreachable: (message?: string) => never;
  soft: <T>(actual: T, message?: string) => Assertion<T>;
  poll: <T>(
    actual: () => T,
    options?: ExpectPollOptions,
  ) => ExpectPollAssertion<T>;
  addEqualityTesters: (testers: Tester[]) => void;
  assertions: (expected: number) => void;
  hasAssertions: () => void;
  addSnapshotSerializer: typeof addSerializer;

  getState: () => MatcherState;
  setState: (state: Partial<MatcherState>) => void;
}

export interface MatcherState extends VitestMatcherState {
  environment: string;
  snapshotState: SnapshotState;
}
