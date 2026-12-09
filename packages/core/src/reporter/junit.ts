import fs from 'node:fs/promises';
import path from 'node:path';
import stripAnsi from 'strip-ansi';
import type {
  GetSourcemap,
  JUnitReporterOptions,
  Reporter,
  SerializedError,
  TestFileResult,
  TestResult,
  TestRunEndPayload,
} from '../types';
import { logger } from '../utils';
import { formatStack, parseErrorStacktrace } from '../utils/error';
import { walkErrorTree } from '../utils/errorTree';
import { getFileSummary } from '../utils/testSummary';
import { reporterFileKey } from './utils';

type JUnitFile =
  TestFileResult | Pick<TestFileResult, 'relativeTestPath' | 'results'>;

function getInterruptedRunFiles(
  results: TestFileResult[],
  testResults: TestResult[],
): JUnitFile[] {
  const files = new Map<string, JUnitFile>();
  for (const file of results) {
    files.set(reporterFileKey(file.project, file.testPath), file);
  }
  for (const test of testResults) {
    const key = reporterFileKey(test.project, test.testPath);
    const file = files.get(key);
    if (!file) {
      files.set(key, {
        relativeTestPath: test.relativeTestPath,
        results: [test],
      });
    } else if (!('summary' in file)) {
      file.results.push(test);
    }
  }
  return Array.from(files.values());
}

interface JUnitTestCase {
  name: string;
  classname: string;
  time: number;
  status: string;
  errors?: {
    message: string;
    type: string;
    details?: string;
  }[];
}

interface JUnitTestSuite {
  name: string;
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
  time: number;
  timestamp: string;
  testcases: JUnitTestCase[];
  systemErr?: string;
}

interface JUnitReport {
  testsuites: {
    name: string;
    tests: number;
    failures: number;
    errors: number;
    skipped: number;
    time: number;
    timestamp: string;
    testsuite: JUnitTestSuite[];
  };
}

export class JUnitReporter implements Reporter {
  private readonly rootPath: string;
  private readonly outputPath?: string;

  constructor({
    rootPath,
    options: { outputPath } = {},
  }: {
    rootPath: string;
    options?: JUnitReporterOptions;
  }) {
    this.rootPath = rootPath;
    this.outputPath = outputPath;
  }

  private sanitizeXml(text: string): string {
    let result = '';

    // XML 1.0 valid chars: \x09 | \x0A | \x0D | [\x20-\uD7FF] | [\uE000-\uFFFD] | [\u{10000}-\u{10FFFF}]
    // Iterate code points to keep valid ones and drop invalid (e.g., 0x1B, other control chars)
    for (const ch of stripAnsi(text)) {
      const cp = ch.codePointAt(0)!;
      const valid =
        cp === 0x09 ||
        cp === 0x0a ||
        cp === 0x0d ||
        (cp >= 0x20 && cp <= 0xd7ff) ||
        (cp >= 0xe000 && cp <= 0xfffd) ||
        (cp >= 0x10000 && cp <= 0x10ffff);
      if (valid) {
        result += ch;
      }
    }
    return result;
  }

  private escapeXml(text: string): string {
    const sanitized = this.sanitizeXml(text);
    return sanitized
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  private async formatErrorDetails(
    error: SerializedError,
    getSourcemap: GetSourcemap,
  ): Promise<string> {
    let details = `${error.message}${error.diff ? `\n${error.diff}` : ''}`;
    const stackFrames = error.stack
      ? await parseErrorStacktrace({
          stack: error.stack,
          fullStack: error.fullStack,
          getSourcemap,
        })
      : [];
    if (stackFrames[0]) {
      details += `\n${formatStack(stackFrames[0], this.rootPath)}`;
    }
    return details;
  }

  private async formatError(
    error: SerializedError,
    getSourcemap: GetSourcemap,
  ): Promise<{ message: string; type: string; details: string }> {
    const lines: string[] = [];
    for (const { error: item, indent, label } of walkErrorTree(error)) {
      const details = await this.formatErrorDetails(item, getSourcemap);
      lines.push(
        item === error
          ? details
          : `${indent}${label}${item.name || 'Error'}: ${details}`,
      );
    }
    return {
      message: this.escapeXml(error.message),
      type: this.escapeXml(error.name || 'Error'),
      details: this.escapeXml(lines.join('\n')),
    };
  }

  private async createJUnitTestCase(
    test: TestResult,
    getSourcemap: GetSourcemap,
  ): Promise<JUnitTestCase> {
    const testCase: JUnitTestCase = {
      name: test.fullName,
      classname: test.relativeTestPath,
      time: (test.duration || 0) / 1000, // Convert to seconds
      status: test.status,
    };

    if (test.errors && test.errors.length > 0) {
      testCase.errors = await Promise.all(
        test.errors.map((error) => this.formatError(error, getSourcemap)),
      );
    }

    return testCase;
  }

  private async createJUnitTestSuite(
    fileResult: JUnitFile,
    getSourcemap: GetSourcemap,
  ): Promise<JUnitTestSuite> {
    const testCases = await Promise.all(
      fileResult.results.map(async (test) =>
        this.createJUnitTestCase(test, getSourcemap),
      ),
    );

    // A file that fails outside of its tests (it throws while loading, or a
    // `beforeAll` / `afterAll` hook fails) has no failed test case to carry the
    // error, so report it as an errored test case named after the file.
    const completedFile = 'summary' in fileResult ? fileResult : undefined;
    const fileErrors =
      completedFile?.status === 'failed' ? (completedFile.errors ?? []) : [];
    const errors = fileErrors.length > 0 ? 1 : 0;

    if (errors) {
      testCases.push({
        name: fileResult.relativeTestPath,
        classname: fileResult.relativeTestPath,
        time: 0,
        status: 'error',
        errors: await Promise.all(
          fileErrors.map((error) => this.formatError(error, getSourcemap)),
        ),
      });
    }

    const summary =
      completedFile?.summary ?? getFileSummary(fileResult.results);
    return {
      name: fileResult.relativeTestPath,
      tests: summary.total + errors,
      failures: summary.failed,
      errors,
      skipped: summary.skipped + summary.todo,
      time: (completedFile?.duration ?? 0) / 1000,
      timestamp: new Date().toISOString(),
      testcases: testCases,
    };
  }

  private generateJUnitXml(report: JUnitReport): string {
    const xmlDeclaration = '<?xml version="1.0" encoding="UTF-8"?>';

    const testsuitesXml = `
<testsuites name="${this.escapeXml(report.testsuites.name)}" tests="${report.testsuites.tests}" failures="${report.testsuites.failures}" errors="${report.testsuites.errors}" skipped="${report.testsuites.skipped}" time="${report.testsuites.time}" timestamp="${this.escapeXml(report.testsuites.timestamp)}">`;

    const testsuiteXmls = report.testsuites.testsuite
      .map((suite) => {
        const testsuiteStart = `
  <testsuite name="${this.escapeXml(suite.name)}" tests="${suite.tests}" failures="${suite.failures}" errors="${suite.errors}" skipped="${suite.skipped}" time="${suite.time}" timestamp="${this.escapeXml(suite.timestamp)}">`;

        const testcaseXmls = suite.testcases
          .map((testcase) => {
            let testcaseXml = `
    <testcase name="${this.escapeXml(testcase.name)}" classname="${this.escapeXml(testcase.classname)}" time="${testcase.time}">`;

            if (testcase.status === 'skipped' || testcase.status === 'todo') {
              testcaseXml += `
      <skipped/>`;
            } else if (
              (testcase.status === 'failed' || testcase.status === 'error') &&
              testcase.errors
            ) {
              const tag = testcase.status === 'error' ? 'error' : 'failure';
              testcase.errors.forEach((error) => {
                testcaseXml += `
      <${tag} message="${error.message}" type="${error.type}">${error.details || ''}</${tag}>`;
              });
            }

            testcaseXml += `
    </testcase>`;
            return testcaseXml;
          })
          .join('');

        const systemErrXml = suite.systemErr
          ? `
    <system-err>${suite.systemErr}</system-err>`
          : '';

        const testsuiteEnd = `
  </testsuite>`;

        return testsuiteStart + testcaseXmls + systemErrXml + testsuiteEnd;
      })
      .join('');

    const testsuitesEnd = `
</testsuites>`;

    return xmlDeclaration + testsuitesXml + testsuiteXmls + testsuitesEnd;
  }

  /** Create directory tree if not exists */
  async tryMkdir(dirname: string): Promise<void> {
    try {
      await fs.mkdir(dirname, { recursive: true });
    } catch (error: any) {
      if (error?.code !== 'EEXIST') {
        throw error;
      }
    }
  }

  async onTestRunEnd({
    results,
    testResults,
    interruptedBy,
    summary,
    duration,
    getSourcemap,
    unhandledErrors,
  }: TestRunEndPayload): Promise<void> {
    const files = interruptedBy
      ? getInterruptedRunFiles(results, testResults)
      : results;
    const testSuites = await Promise.all(
      files.map((fileResult) =>
        this.createJUnitTestSuite(fileResult, getSourcemap),
      ),
    );

    const fileErrors = testSuites.reduce(
      (total, suite) => total + suite.errors,
      0,
    );

    if (unhandledErrors.length > 0) {
      const unhandledDetails = await Promise.all(
        unhandledErrors.map((error) => this.formatError(error, getSourcemap)),
      );
      testSuites.push({
        name: 'rstest unhandled errors',
        tests: 0,
        failures: 0,
        errors: unhandledErrors.length,
        skipped: 0,
        time: 0,
        timestamp: new Date().toISOString(),
        testcases: [],
        systemErr: unhandledDetails.map(({ details }) => details).join('\n\n'),
      });
    }

    const totalTests = summary.tests.total + fileErrors;
    const totalFailures = summary.tests.failed;
    const totalErrors = unhandledErrors.length + fileErrors;
    const totalSkipped = summary.tests.skipped + summary.tests.todo;
    const totalTime = duration.testTime / 1000; // Convert to seconds

    const report: JUnitReport = {
      testsuites: {
        name: 'rstest tests',
        tests: totalTests,
        failures: totalFailures,
        errors: totalErrors,
        skipped: totalSkipped,
        time: totalTime,
        timestamp: new Date().toISOString(),
        testsuite: testSuites,
      },
    };

    const xmlContent = this.generateJUnitXml(report);

    if (this.outputPath) {
      try {
        const dirname = path.dirname(this.outputPath);
        await this.tryMkdir(dirname);
        await fs.writeFile(this.outputPath, xmlContent, 'utf-8');
        logger.log(`JUnit XML report written to: ${this.outputPath}`);
      } catch (error) {
        logger.stderr(
          `Failed to write JUnit XML report to ${this.outputPath}:`,
          error,
        );
        // Fallback to console output
        logger.log('JUnit XML Report:');
        logger.log(xmlContent);
      }
    } else {
      // Output to console by default
      logger.log(xmlContent);
    }
  }
}
