import type { RawTestInfo } from '@rstest/core/internal/browser-runtime';
import type { TestCaseStartPayload } from '../types';
import type { CaseInfo } from '../utils/constants';

/**
 * Single owner of the inbound case → {@link CaseInfo} projection used by every
 * protocol path that materializes a case (file-ready, case-start, case-result,
 * file-complete). Callers that omit `previousCase` get exactly the two-tier
 * `testPath || filePath` and bare-`location` behavior the case-result and
 * file-complete handlers previously hand-rolled inline; passing `previousCase`
 * additionally falls back to the prior case's `filePath`/`location`.
 */
export const projectCaseInfo = ({
  filePath,
  test,
  status,
  previousCase,
}: {
  filePath: string;
  test: {
    testId: string;
    name: string;
    parentNames?: string[];
    testPath?: string;
    location?: CaseInfo['location'];
    errors?: CaseInfo['errors'];
    duration?: number;
  };
  status: CaseInfo['status'];
  previousCase?: CaseInfo;
}): CaseInfo => {
  const parentNames = (test.parentNames ?? []).filter(Boolean);
  const fullName = [...parentNames, test.name].join('  ') || test.name;

  return {
    id: test.testId,
    name: test.name,
    parentNames,
    fullName,
    status,
    duration:
      test.duration ??
      (status === previousCase?.status ? previousCase.duration : undefined),
    errors:
      status === 'failed' ? (test.errors ?? previousCase?.errors) : undefined,
    filePath: test.testPath || previousCase?.filePath || filePath,
    location: test.location ?? previousCase?.location,
  };
};

export const buildCollectedCaseMap = ({
  filePath,
  tests,
  previousCases,
}: {
  filePath: string;
  tests: RawTestInfo[];
  previousCases: Record<string, CaseInfo>;
}): Record<string, CaseInfo> => {
  const nextFile: Record<string, CaseInfo> = {};

  const visit = (test: RawTestInfo) => {
    if (test.type === 'suite') {
      for (const child of test.tests) {
        visit(child);
      }
      return;
    }

    const previous = previousCases[test.testId];

    nextFile[test.testId] = projectCaseInfo({
      filePath,
      test,
      status: previous?.status ?? 'idle',
      previousCase: previous,
    });
  };

  for (const test of tests) {
    visit(test);
  }

  return nextFile;
};

export const upsertRunningCase = ({
  filePath,
  test,
  previousCases,
}: {
  filePath: string;
  test: TestCaseStartPayload;
  previousCases: Record<string, CaseInfo>;
}): Record<string, CaseInfo> => {
  const previous = previousCases[test.testId];

  return {
    ...previousCases,
    [test.testId]: projectCaseInfo({
      filePath,
      test,
      status: 'running',
      previousCase: previous,
    }),
  };
};

export const resetRunningCasesForFiles = (
  prev: Record<string, Record<string, CaseInfo>>,
  files: readonly string[],
): Record<string, Record<string, CaseInfo>> => {
  let next: Record<string, Record<string, CaseInfo>> | undefined;
  for (const file of files) {
    const fileCases = prev[file];
    if (!fileCases) {
      continue;
    }
    let updatedCases: Record<string, CaseInfo> | undefined;
    for (const [id, info] of Object.entries(fileCases)) {
      if (info.status === 'running') {
        updatedCases ??= { ...fileCases };
        updatedCases[id] = { ...info, status: 'idle' };
      }
    }
    if (updatedCases) {
      next ??= { ...prev };
      next[file] = updatedCases;
    }
  }
  return next ?? prev;
};
