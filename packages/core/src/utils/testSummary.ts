import type { RawTestResult, TestFileSummary } from '../types';

export const isFlakyResult = (
  result: Pick<RawTestResult, 'status' | 'retryCount'>,
): boolean => result.status === 'passed' && (result.retryCount ?? 0) > 0;

export const getFileSummary = (
  results: readonly Pick<RawTestResult, 'status' | 'retryCount'>[],
): TestFileSummary => {
  const summary = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    todo: 0,
    flaky: 0,
  };
  addToFileSummary(summary, results);
  return summary;
};

export const addToFileSummary = (
  summary: TestFileSummary,
  results: readonly Pick<RawTestResult, 'status' | 'retryCount'>[],
): void => {
  summary.total += results.length;
  for (let i = 0; i < results.length; i++) {
    const result = results[i]!;
    summary[result.status]++;
    if (isFlakyResult(result)) summary.flaky++;
  }
};
