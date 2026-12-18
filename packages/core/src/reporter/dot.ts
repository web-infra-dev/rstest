import type {
  DotReporterOptions,
  Reporter,
  TestResult,
  TestResultStatus,
  TestRunEndPayload,
  UserConsoleLog,
} from '../types';
import { color, flushOutputStreams } from '../utils';
import { printSummaryErrorLogs, printSummaryLog } from './summary';
import {
  logUserConsoleLog,
  markReporterSkipsStreamFlush,
  shouldFlushOutputStreams,
} from './utils';

const DOT_BY_STATUS = {
  failed: 'x',
  passed: '·',
  skipped: '-',
  todo: '*',
} as const satisfies Record<TestResultStatus, string>;

const COLOR_BY_STATUS = {
  failed: 'red',
  passed: 'green',
  skipped: 'yellow',
  todo: 'gray',
} as const satisfies Record<TestResultStatus, keyof typeof color>;

export class DotReporter implements Reporter {
  private readonly rootPath: string;
  private readonly options: DotReporterOptions;
  private readonly outputStream: NonNullable<
    DotReporterOptions['logger']
  >['outputStream'];
  private readonly getColumns: NonNullable<
    DotReporterOptions['logger']
  >['getColumns'];
  private currentColumn = 0;

  constructor({
    rootPath,
    options = {},
  }: {
    rootPath: string;
    options: DotReporterOptions;
  }) {
    this.rootPath = rootPath;
    this.options = options;
    if (options.logger) {
      markReporterSkipsStreamFlush(this);
    }
    this.outputStream = options.logger?.outputStream ?? process.stdout;
    this.getColumns =
      options.logger?.getColumns ??
      (() => ('columns' in process.stdout ? process.stdout.columns || 80 : 80));
  }

  onTestCaseResult(result: TestResult): void {
    const marker = color[COLOR_BY_STATUS[result.status]](
      DOT_BY_STATUS[result.status],
    );
    this.outputStream.write(marker);
    this.currentColumn += 1;

    if (this.currentColumn >= this.getColumnWidth()) {
      this.outputStream.write('\n');
      this.currentColumn = 0;
    }
  }

  onUserConsoleLog(log: UserConsoleLog): void {
    this.flushLine();
    logUserConsoleLog(this.rootPath, log);
  }

  onExit(): void {
    this.flushLine();
  }

  async onTestRunEnd({
    results,
    testResults,
    duration,
    interruptedBy,
    summary,
    getSourcemap,
    snapshotSummary,
    rerunTestPaths,
    unhandledErrors,
  }: TestRunEndPayload): Promise<void> {
    this.flushLine();

    if (this.options.summary === false) {
      return;
    }

    const hasErrorLogs = await printSummaryErrorLogs({
      testResults,
      results,
      unhandledErrors,
      rootPath: this.rootPath,
      getSourcemap,
      rerunTestPaths,
    });

    if (hasErrorLogs && shouldFlushOutputStreams(this)) {
      await flushOutputStreams();
    }

    printSummaryLog({
      results,
      duration,
      interruptedBy,
      summary,
      rootPath: this.rootPath,
      snapshotSummary,
    });
  }

  private flushLine(): void {
    if (this.currentColumn === 0) {
      return;
    }

    this.outputStream.write('\n');
    this.currentColumn = 0;
  }

  private getColumnWidth(): number {
    return Math.max(1, this.getColumns() || 80);
  }
}
