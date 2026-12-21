import type {
  RstestTestState,
  TestCaseInfo,
  TestFileInfo,
  TestFileResult,
  TestResult,
} from '../../types';
import { reporterFileKey } from '../../reporter/utils';

function removeRunningTest(tests: TestCaseInfo[], testId: string): void {
  for (let i = 0; i < tests.length; i++) {
    if (tests[i]!.testId === testId) {
      if (i === tests.length - 1) {
        tests.pop();
      } else {
        tests.splice(i, 1);
      }
      return;
    }
  }
}

export class TestStateManager {
  public runningModules: ReturnType<RstestTestState['getRunningModules']> =
    new Map();

  public testModules: TestFileResult[] = [];
  public testFiles: string[] | undefined = undefined;
  private failedTestCount = 0;

  onTestFileStart({
    project,
    testPath,
    relativeTestPath,
  }: Pick<TestFileInfo, 'project' | 'testPath' | 'relativeTestPath'>): void {
    const key = reporterFileKey(project, testPath);
    const currentModule = this.runningModules.get(key);
    if (currentModule) {
      this.failedTestCount -= currentModule.results.filter(
        (result) => result.status === 'failed',
      ).length;
    }
    this.runningModules.set(key, {
      relativeTestPath,
      runningTests: [],
      results: [],
    });
  }

  onTestCaseResult(result: TestResult): void {
    const key = reporterFileKey(result.project, result.testPath);
    const currentModule = this.runningModules.get(key);
    if (!currentModule) {
      this.runningModules.set(key, {
        relativeTestPath: result.relativeTestPath,
        runningTests: [],
        results: [result],
      });
    } else {
      removeRunningTest(currentModule.runningTests, result.testId);
      currentModule.results.push(result);
    }
    if (result.status === 'failed') {
      this.failedTestCount++;
    }
  }

  onTestCaseStart(test: TestCaseInfo): void {
    const key = reporterFileKey(test.project, test.testPath);
    const currentModule = this.runningModules.get(key);
    if (!currentModule) {
      this.runningModules.set(key, {
        relativeTestPath: test.relativeTestPath,
        runningTests: [test],
        results: [],
      });
    } else {
      removeRunningTest(currentModule.runningTests, test.testId);
      currentModule.runningTests.push(test);
    }
  }

  getCountOfFailedTests(): number {
    return this.failedTestCount;
  }

  onTestFileResult(test: TestFileResult): void {
    const key = reporterFileKey(test.project, test.testPath);
    const currentModule = this.runningModules.get(key);
    if (currentModule) {
      this.failedTestCount -= currentModule.results.filter(
        (result) => result.status === 'failed',
      ).length;
    }
    this.runningModules.delete(key);
    this.failedTestCount +=
      test.results.length > 0
        ? test.results.filter((result) => result.status === 'failed').length
        : test.status === 'failed'
          ? 1
          : 0;
    this.testModules.push(test);
  }

  reset(): void {
    this.runningModules.clear();
    this.testModules = [];
    this.testFiles = undefined;
    this.failedTestCount = 0;
  }
}
