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
import {
  PerFileEventBuffer,
  type ReportAttachment,
  type ReportCounts,
  toReportAttachments,
  toReportCounts,
  toReportDuration,
} from './utils';

type JsonTestResult = Omit<TestResult, 'relativeTestPath' | 'attachments'> & {
  attachments?: ReportAttachment[];
};

type JsonReport = {
  tool: 'rstest';
  version: string;
  status: TestRunEndPayload['status'];
  interruptedBy?: TestRunEndPayload['interruptedBy'];
  cancelled?: TestRunEndPayload['cancelled'];
  summary: ReportCounts;
  durationMs: ReturnType<typeof toReportDuration>;
  snapshot: SnapshotSummary;
  files: Array<
    Omit<
      TestFileResult,
      'results' | 'relativeTestPath' | 'summary' | 'attachments'
    > & {
      attachments?: ReportAttachment[];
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
    const { relativeTestPath, attachments, ...result } = test;
    const normalizedAttachments = toReportAttachments(attachments);
    return {
      ...result,
      testPath: relativeTestPath,
      ...(normalizedAttachments && { attachments: normalizedAttachments }),
    };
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
    cancelled,
  }: TestRunEndPayload): JsonReport {
    const logs = this.logs.get();
    const normalizedTests = new Map<TestResult, JsonTestResult>();
    return {
      tool: 'rstest',
      version: RSTEST_VERSION,
      status,
      ...(interruptedBy && { interruptedBy }),
      ...(cancelled && { cancelled }),
      summary: toReportCounts(summary),
      durationMs: toReportDuration(duration),
      snapshot: snapshotSummary,
      // File entries keep their pre-1.0 shape: `testPath` is the only path
      // field the report exposes, and per-file counts stay out because the
      // run-level `summary` already carries them.
      files: results.map((fileResult) => {
        const {
          relativeTestPath,
          summary: _summary,
          attachments,
          ...file
        } = fileResult;
        const normalizedAttachments = toReportAttachments(attachments);
        return {
          ...file,
          testPath: relativeTestPath,
          ...(normalizedAttachments && { attachments: normalizedAttachments }),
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
    // Watch drops deleted files from the result snapshot; interrupted runs are
    // terminal one-shot exits whose in-flight files may have logged before
    // completing any test case.
    if (!payload.interruptedBy) {
      this.logs.prune(payload.results);
    }

    const report = this.createReport(payload);

    await this.writeReport(`${JSON.stringify(report, null, 2)}\n`);
  }
}
