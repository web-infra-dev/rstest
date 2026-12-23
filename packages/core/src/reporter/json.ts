import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  JsonReporterOptions,
  Reporter,
  SerializedError,
  SnapshotSummary,
  TestFileInfo,
  TestFileResult,
  TestResult,
  TestRunEndPayload,
  UserConsoleLog,
} from '../types';
import { logger } from '../utils';
import { PerFileEventBuffer, toReportCounts, toReportDuration } from './utils';

type JsonTestResult = Omit<TestResult, 'relativeTestPath'>;

type JsonReport = {
  tool: 'rstest';
  version: string;
  status: TestRunEndPayload['status'];
  interruptedBy?: NodeJS.Signals;
  summary: {
    testFiles: number;
    failedFiles: number;
    tests: number;
    failedTests: number;
    passedTests: number;
    skippedTests: number;
    todoTests: number;
  };
  durationMs: ReturnType<typeof toReportDuration>;
  snapshot: SnapshotSummary;
  files: Array<
    Omit<TestFileResult, 'results' | 'relativeTestPath' | 'summary'> & {
      results: JsonTestResult[];
    }
  >;
  tests: JsonTestResult[];
  consoleLogs?: Array<
    Omit<UserConsoleLog, 'relativeTestPath'> & { testPath: string }
  >;
  unhandledErrors?: SerializedError[];
};

export class JsonReporter implements Reporter {
  private readonly outputPath?: string;
  private readonly logs = new PerFileEventBuffer<UserConsoleLog>();

  constructor({ options }: { options?: JsonReporterOptions }) {
    this.outputPath = options?.outputPath;
  }

  // A watch rerun replays the whole file, so its previous logs are stale.
  // Dropping them in place keeps `consoleLogs` in global arrival order, which is
  // the only temporal signal the payload carries.
  onTestFileStart(test: TestFileInfo): void {
    this.logs.reset(test);
  }

  onUserConsoleLog(log: UserConsoleLog): void {
    this.logs.push(log, log);
  }

  private normalizeTest(test: TestResult): JsonTestResult {
    const { relativeTestPath, ...result } = test;
    result.testPath = relativeTestPath;
    return result;
  }

  private createReport({
    results,
    testResults,
    duration,
    snapshotSummary,
    unhandledErrors,
    summary,
    status,
    interruptedBy,
  }: TestRunEndPayload): JsonReport {
    const logs = this.logs.get();
    const normalizedTests = new Map<TestResult, JsonTestResult>();
    return {
      tool: 'rstest',
      version: RSTEST_VERSION,
      status,
      ...(interruptedBy && { interruptedBy }),
      summary: toReportCounts(summary),
      durationMs: toReportDuration(duration),
      snapshot: snapshotSummary,
      // File entries keep their pre-1.0 shape: `testPath` is the only path
      // field the report exposes, and per-file counts stay out because the
      // run-level `summary` already carries them.
      files: results.map((fileResult) => {
        const { relativeTestPath, summary: _summary, ...file } = fileResult;
        return {
          ...file,
          testPath: relativeTestPath,
          results: fileResult.results.map((test) => {
            const normalized = this.normalizeTest(test);
            normalizedTests.set(test, normalized);
            return normalized;
          }),
        };
      }),
      tests: testResults.map(
        (test) => normalizedTests.get(test) ?? this.normalizeTest(test),
      ),
      consoleLogs: logs.length
        ? logs.map(({ relativeTestPath, ...log }) => ({
            ...log,
            testPath: relativeTestPath,
          }))
        : undefined,
      // Already plain serialized errors, written as is like the errors in
      // `files` and `tests`, so each keeps its `cause` chain.
      unhandledErrors,
    };
  }

  private async writeReport(content: string): Promise<void> {
    if (!this.outputPath) {
      logger.log(content);
      return;
    }

    try {
      await fs.mkdir(path.dirname(this.outputPath), { recursive: true });
      await fs.writeFile(this.outputPath, content, 'utf-8');
      logger.log(`JSON report written to: ${this.outputPath}`);
    } catch (error) {
      logger.stderr(
        `Failed to write JSON report to ${this.outputPath}:`,
        error,
      );
      logger.log(content);
    }
  }

  async onTestRunEnd(payload: TestRunEndPayload): Promise<void> {
    const { results, testResults, interruptedBy } = payload;
    // A watch session drops deleted files from the result snapshot; the buffered
    // logs have no such signal of their own, so the reported file set prunes
    // them. Without this the report would carry logs for a file it does not
    // list, and the buffer would grow for the whole session. On an interrupted
    // run, in-flight files may report test cases without finishing a file
    // result, so keep logs for files present in `testResults` as well.
    this.logs.prune(interruptedBy ? [...results, ...testResults] : results);

    const report = this.createReport(payload);

    await this.writeReport(`${JSON.stringify(report, null, 2)}\n`);
  }
}
