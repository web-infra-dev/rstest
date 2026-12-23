import fs from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const UNSET_ENV = ['RSTEST_NO_AGENT'];

const normalizeStdout = (stdout: string) =>
  stdout
    .trimStart()
    .replace(/tool: "@rstest\/core@[^"]+"/g, 'tool: "@rstest/core@<version>"')
    .replace(/timestamp: ".*?"/g, 'timestamp: "<timestamp>"')
    .replace(
      / {2}"durationMs": \{\n {4}"total": \d+,\n {4}"build": \d+,\n {4}"tests": \d+\n {2}\}/,
      '  "durationMs": {\n    "total": 0,\n    "build": 0,\n    "tests": 0\n  }',
    )
    .replace(/"duration": \d+/g, '"duration": 0');

describe('md', () => {
  it('formats assertion errors with expected/actual', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'agent-md/index', '-c', './rstest.agentMd.config.mts'],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const normalized = normalizeStdout(cli.stdout);
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "failed",
        "counts": {
          "testFiles": 1,
          "failedFiles": 1,
          "tests": 1,
          "failedTests": 1,
          "passedTests": 0,
          "skippedTests": 0,
          "todoTests": 0,
          "flakyTests": 0
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 0,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Failures

      ### [F01] fixtures/agent-md/index.test.ts :: agent-md > fails with diff

      details:

      \`\`\`json
      {
        "testPath": "fixtures/agent-md/index.test.ts",
        "project": "rstest",
        "fullName": "agent-md > fails with diff",
        "status": "failed",
        "duration": 0,
        "retryCount": 0,
        "errors": [
          {
            "type": "AssertionError",
            "message": "expected 2 to be 3 // Object.is equality",
            "stackFrames": []
          }
        ]
      }
      \`\`\`

      diff:

      \`\`\`diff
      - Expected
      + Received

      - 3
      + 2
      \`\`\`

      "
    `);
  });

  it('labels snapshot mismatch errors', async ({ onTestFinished }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'agent-md/snapshotMismatch',
        '-c',
        './rstest.agentMd.snapshotMismatch.config.mts',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const normalized = normalizeStdout(cli.stdout);
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "failed",
        "counts": {
          "testFiles": 1,
          "failedFiles": 1,
          "tests": 1,
          "failedTests": 1,
          "passedTests": 0,
          "skippedTests": 0,
          "todoTests": 0,
          "flakyTests": 0
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 1,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Failures

      ### [F01] fixtures/agent-md/snapshotMismatch.test.ts :: agent-md > fails with snapshot mismatch

      details:

      \`\`\`json
      {
        "testPath": "fixtures/agent-md/snapshotMismatch.test.ts",
        "project": "rstest",
        "fullName": "agent-md > fails with snapshot mismatch",
        "status": "failed",
        "duration": 0,
        "retryCount": 0,
        "errors": [
          {
            "type": "SnapshotMismatchError",
            "message": "Snapshot \`agent-md > fails with snapshot mismatch 1\` mismatched",
            "stackFrames": []
          }
        ]
      }
      \`\`\`

      diff:

      \`\`\`diff
      - Expected
      + Received

        {
      -   "a": 2,
      +   "a": 1,
        }
      \`\`\`

      "
    `);
  });

  it('includes console output when enabled', async ({ onTestFinished }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'agent-md/console',
        '-c',
        './rstest.agentMd.console.config.mts',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const normalized = normalizeStdout(cli.stdout);
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "failed",
        "counts": {
          "testFiles": 1,
          "failedFiles": 1,
          "tests": 1,
          "failedTests": 1,
          "passedTests": 0,
          "skippedTests": 0,
          "todoTests": 0,
          "flakyTests": 0
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 0,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Failures

      ### [F01] fixtures/agent-md/console.test.ts :: agent-md > fails with console output

      details:

      \`\`\`json
      {
        "testPath": "fixtures/agent-md/console.test.ts",
        "project": "rstest",
        "fullName": "agent-md > fails with console output",
        "status": "failed",
        "duration": 0,
        "retryCount": 0,
        "errors": [
          {
            "type": "AssertionError",
            "message": "expected 1 to be 2 // Object.is equality",
            "stackFrames": []
          }
        ]
      }
      \`\`\`

      diff:

      \`\`\`diff
      - Expected
      + Received

      - 2
      + 1
      \`\`\`

      codeFrame (error 1):

      \`\`\`text
         6 |     console.warn('hello from console.warn');
         7 |     console.error('hello from console.error');
      >  8 |     expect(1).toBe(2);
           |               ^
         9 |   });
        10 | });
      \`\`\`

      console:

      \`\`\`text
      [stdout] log: hello from console.log
      [stderr] warn: hello from console.warn
      [stderr] error: hello from console.error
      \`\`\`

      "
    `);
  });

  it('formats thrown errors', async ({ onTestFinished }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'agent-md/throw',
        '-c',
        './rstest.agentMd.throw.config.mts',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const normalized = normalizeStdout(cli.stdout);
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "failed",
        "counts": {
          "testFiles": 1,
          "failedFiles": 1,
          "tests": 1,
          "failedTests": 1,
          "passedTests": 0,
          "skippedTests": 0,
          "todoTests": 0,
          "flakyTests": 0
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 0,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Failures

      ### [F01] fixtures/agent-md/throw.test.ts :: agent-md > fails with thrown error

      details:

      \`\`\`json
      {
        "testPath": "fixtures/agent-md/throw.test.ts",
        "project": "rstest",
        "fullName": "agent-md > fails with thrown error",
        "status": "failed",
        "duration": 0,
        "retryCount": 0,
        "errors": [
          {
            "type": "Error",
            "message": "boom",
            "stackFrames": []
          }
        ]
      }
      \`\`\`

      "
    `);
  });

  it('does not read an error message as a stack frame', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'agent-md/messageLocation',
        '-c',
        './rstest.agentMd.messageLocation.config.mts',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const normalized = normalizeStdout(cli.stdout);
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "failed",
        "counts": {
          "testFiles": 1,
          "failedFiles": 1,
          "tests": 1,
          "failedTests": 1,
          "passedTests": 0,
          "skippedTests": 0,
          "todoTests": 0,
          "flakyTests": 0
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 0,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Failures

      ### [F01] fixtures/agent-md/messageLocation.test.ts :: agent-md > connects to the database

      details:

      \`\`\`json
      {
        "testPath": "fixtures/agent-md/messageLocation.test.ts",
        "project": "rstest",
        "fullName": "agent-md > connects to the database",
        "status": "failed",
        "duration": 0,
        "retryCount": 0,
        "errors": [
          {
            "type": "Error",
            "message": "connect ECONNREFUSED 127.0.0.1:5432",
            "topFrame": {
              "file": "fixtures/agent-md/messageLocation.test.ts",
              "line": 4,
              "column": 9,
              "method": "connect"
            },
            "stackFrames": []
          }
        ],
        "candidateFiles": [
          {
            "path": "fixtures/agent-md/messageLocation.test.ts",
            "line": 4
          }
        ]
      }
      \`\`\`

      "
    `);
  });

  it('labels timeout errors', async ({ onTestFinished }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'agent-md/timeout',
        '-c',
        './rstest.agentMd.timeout.config.mts',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const normalized = normalizeStdout(cli.stdout);
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "failed",
        "counts": {
          "testFiles": 1,
          "failedFiles": 1,
          "tests": 1,
          "failedTests": 1,
          "passedTests": 0,
          "skippedTests": 0,
          "todoTests": 0,
          "flakyTests": 0
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 0,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Failures

      ### [F01] fixtures/agent-md/timeout.test.ts :: agent-md > fails with timeout

      details:

      \`\`\`json
      {
        "testPath": "fixtures/agent-md/timeout.test.ts",
        "project": "rstest",
        "fullName": "agent-md > fails with timeout",
        "status": "failed",
        "duration": 0,
        "retryCount": 0,
        "errors": [
          {
            "type": "Error",
            "message": "test timed out in 20ms (no expect assertions completed)",
            "stackFrames": []
          }
        ]
      }
      \`\`\`

      "
    `);
  });

  it('prints failure list and truncates failure details', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'agent-md/truncated',
        '-c',
        './rstest.agentMd.truncated.config.mts',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const normalized = normalizeStdout(cli.stdout);
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "failed",
        "counts": {
          "testFiles": 1,
          "failedFiles": 1,
          "tests": 5,
          "failedTests": 5,
          "passedTests": 0,
          "skippedTests": 0,
          "todoTests": 0,
          "flakyTests": 0
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 0,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Failures

      Truncated failures: showing full details for first 2 of 5 failures.
      For failures beyond 2, only minimal fields are shown in the failure list. Use the repro command to rerun a specific failure for full details.

      ### Failure List

      - [F01] fixtures/agent-md/truncated.test.ts :: agent-md > truncated case 1
        - type: AssertionError
        - message: expected 1 to be 2 // Object.is equality
        - expected: 2
        - actual: 1
        - repro: pnpm exec rstest 'fixtures/agent-md/truncated.test.ts' --config 'rstest.agentMd.truncated.config.mts' --testNamePattern 'agent-md > truncated case 1'
      - [F02] fixtures/agent-md/truncated.test.ts :: agent-md > truncated case 2
        - type: AssertionError
        - message: expected 2 to be 3 // Object.is equality
        - expected: 3
        - actual: 2
        - repro: pnpm exec rstest 'fixtures/agent-md/truncated.test.ts' --config 'rstest.agentMd.truncated.config.mts' --testNamePattern 'agent-md > truncated case 2'
      - [F03] fixtures/agent-md/truncated.test.ts :: agent-md > truncated case 3
        - type: AssertionError
        - message: expected 3 to be 4 // Object.is equality
        - expected: 4
        - actual: 3
        - repro: pnpm exec rstest 'fixtures/agent-md/truncated.test.ts' --config 'rstest.agentMd.truncated.config.mts' --testNamePattern 'agent-md > truncated case 3'
      - [F04] fixtures/agent-md/truncated.test.ts :: agent-md > truncated case 4
        - type: AssertionError
        - message: expected 4 to be 5 // Object.is equality
        - expected: 5
        - actual: 4
        - repro: pnpm exec rstest 'fixtures/agent-md/truncated.test.ts' --config 'rstest.agentMd.truncated.config.mts' --testNamePattern 'agent-md > truncated case 4'
      - [F05] fixtures/agent-md/truncated.test.ts :: agent-md > truncated case 5
        - type: AssertionError
        - message: expected 5 to be 6 // Object.is equality
        - expected: 6
        - actual: 5
        - repro: pnpm exec rstest 'fixtures/agent-md/truncated.test.ts' --config 'rstest.agentMd.truncated.config.mts' --testNamePattern 'agent-md > truncated case 5'

      ### Failure Details (first 2)

      ### [F01] fixtures/agent-md/truncated.test.ts :: agent-md > truncated case 1

      repro:

      \`\`\`bash
      pnpm exec rstest 'fixtures/agent-md/truncated.test.ts' --config 'rstest.agentMd.truncated.config.mts' --testNamePattern 'agent-md > truncated case 1'
      \`\`\`

      details:

      \`\`\`json
      {
        "testPath": "fixtures/agent-md/truncated.test.ts",
        "project": "rstest",
        "fullName": "agent-md > truncated case 1",
        "status": "failed",
        "duration": 0,
        "retryCount": 0,
        "errors": [
          {
            "type": "AssertionError",
            "message": "expected 1 to be 2 // Object.is equality",
            "stackFrames": []
          }
        ]
      }
      \`\`\`

      diff:

      \`\`\`diff
      - Expected
      + Received

      - 2
      + 1
      \`\`\`

      ### [F02] fixtures/agent-md/truncated.test.ts :: agent-md > truncated case 2

      repro:

      \`\`\`bash
      pnpm exec rstest 'fixtures/agent-md/truncated.test.ts' --config 'rstest.agentMd.truncated.config.mts' --testNamePattern 'agent-md > truncated case 2'
      \`\`\`

      details:

      \`\`\`json
      {
        "testPath": "fixtures/agent-md/truncated.test.ts",
        "project": "rstest",
        "fullName": "agent-md > truncated case 2",
        "status": "failed",
        "duration": 0,
        "retryCount": 0,
        "errors": [
          {
            "type": "AssertionError",
            "message": "expected 2 to be 3 // Object.is equality",
            "stackFrames": []
          }
        ]
      }
      \`\`\`

      diff:

      \`\`\`diff
      - Expected
      + Received

      - 3
      + 2
      \`\`\`

      "
    `);
  });

  it('omits lists on non-focused passing runs', async ({ onTestFinished }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', '-c', './rstest.agentMd.pass.config.mts'],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(0);

    const normalized = normalizeStdout(cli.stdout);
    expect(normalized).not.toContain('## Tests');
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "passed",
        "counts": {
          "testFiles": 2,
          "failedFiles": 0,
          "tests": 14,
          "failedTests": 0,
          "passedTests": 13,
          "skippedTests": 1,
          "todoTests": 0,
          "flakyTests": 0
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 0,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Failures

      No test failures reported.

      Note: all tests passed. Lists omitted for brevity.
      "
    `);
  });

  it('prints passed and skipped lists on focused passing runs', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'agent-md-pass', '-c', './rstest.agentMd.pass.config.mts'],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(0);

    const normalized = normalizeStdout(cli.stdout);
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "passed",
        "counts": {
          "testFiles": 2,
          "failedFiles": 0,
          "tests": 14,
          "failedTests": 0,
          "passedTests": 13,
          "skippedTests": 1,
          "todoTests": 0,
          "flakyTests": 0
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 0,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Tests

      ### Passed

      - fixtures/agent-md-pass/focusedSkip.test.ts :: agent-md-pass > passed case
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 1
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 2
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 3
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 4
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 5
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 6
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 7
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 8
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 9
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 10
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 11
      - fixtures/agent-md-pass/many.test.ts :: agent-md-pass > case 12

      ### Skipped

      - fixtures/agent-md-pass/focusedSkip.test.ts :: agent-md-pass > skipped case

      ## Failures

      No test failures reported.
      "
    `);
  });

  it('reports uncaught exceptions as file failures', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'agent-md/unhandled',
        '-c',
        './rstest.agentMd.unhandled.config.mts',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const normalized = normalizeStdout(cli.stdout);
    // uncaughtException is reported as a file failure, not unhandled error
    expect(normalized).toContain('"failedFiles": 1');
    expect(normalized).toContain('"type": "uncaughtException"');
    expect(normalized).toContain('unhandled async error');
  });

  it('omits bundler runtime frames and candidate files', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'agent-md/bundlerFrames',
        '-c',
        './rstest.agentMd.importError.config.mts',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: { AI_AGENT: 'rstest-e2e' },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);
    expect(cli.stdout).toContain('Missing config file');
    expect(cli.stdout).toContain(
      '"file": "fixtures/agent-md/importError/config.ts"',
    );
    expect(cli.stdout).toContain(
      '"path": "fixtures/agent-md/importError/config.ts"',
    );
    expect(cli.stdout).not.toContain('dist/.rstest-temp');
    expect(cli.stdout).not.toContain('requireModule');
  });

  it('reports module load errors without rstest runtime frames', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'agent-md/importError',
        '-c',
        './rstest.agentMd.importError.config.mts',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const normalized = normalizeStdout(cli.stdout);
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "failed",
        "counts": {
          "testFiles": 1,
          "failedFiles": 1,
          "tests": 0,
          "failedTests": 0,
          "passedTests": 0,
          "skippedTests": 0,
          "todoTests": 0,
          "flakyTests": 0
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 0,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Failures

      ### [F01] fixtures/agent-md/importError.test.ts

      details:

      \`\`\`json
      {
        "testPath": "fixtures/agent-md/importError.test.ts",
        "project": "rstest",
        "fullName": "",
        "status": "failed",
        "retryCount": 0,
        "errors": [
          {
            "type": "Error",
            "message": "Missing config file",
            "stackFrames": [
              {
                "file": "fixtures/agent-md/importError/config.ts",
                "line": 2,
                "column": 9,
                "method": "readConfig"
              },
              {
                "file": "fixtures/agent-md/importError/config.ts",
                "line": 5,
                "column": 23,
                "method": "Object../fixtures/agent-md/importError/config.ts"
              }
            ]
          }
        ],
        "candidateFiles": [
          {
            "path": "fixtures/agent-md/importError/config.ts",
            "line": 2
          }
        ]
      }
      \`\`\`

      "
    `);
  });

  it('shows the cause and members of an aggregate error', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'agent-md/errorCause',
        '-c',
        './rstest.agentMd.errorCause.config.mts',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const normalized = normalizeStdout(cli.stdout);
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "failed",
        "counts": {
          "testFiles": 1,
          "failedFiles": 1,
          "tests": 1,
          "failedTests": 1,
          "passedTests": 0,
          "skippedTests": 0,
          "todoTests": 0,
          "flakyTests": 0
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 0,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Failures

      ### [F01] fixtures/agent-md/errorCause.test.ts :: agent-md > fails with an error cause

      details:

      \`\`\`json
      {
        "testPath": "fixtures/agent-md/errorCause.test.ts",
        "project": "rstest",
        "fullName": "agent-md > fails with an error cause",
        "status": "failed",
        "duration": 0,
        "retryCount": 0,
        "errors": [
          {
            "type": "AggregateError",
            "message": "Failed to load user",
            "topFrame": {
              "file": "fixtures/agent-md/errorCause.test.ts",
              "line": 11,
              "column": 11,
              "method": "loadUser"
            },
            "stackFrames": [],
            "cause": {
              "type": "Error",
              "message": "connect ECONNREFUSED 127.0.0.1:5432",
              "topFrame": {
                "file": "fixtures/agent-md/errorCause.test.ts",
                "line": 4,
                "column": 9,
                "method": "connect"
              },
              "stackFrames": []
            },
            "errors": [
              {
                "type": "TypeError",
                "message": "Invalid cached user",
                "topFrame": {
                  "file": "fixtures/agent-md/errorCause.test.ts",
                  "line": 12,
                  "column": 8,
                  "method": "loadUser"
                },
                "stackFrames": []
              }
            ]
          }
        ]
      }
      \`\`\`

      "
    `);
  });

  it('shows the cause and nested members of an unhandled aggregate error', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'agent-md/errorCause',
        '-c',
        './rstest.agentMd.globalSetupCause.config.mts',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const [, unhandledErrorJson = ''] =
      /### Unhandled Error 1\n\n```json\n([\s\S]*?)\n```/.exec(cli.stdout) ??
      [];
    expect(JSON.parse(unhandledErrorJson).cause.stack).toMatch(
      /at connect .*globalSetupCause\.ts:2:9/,
    );
    // Stack headers are stable across platforms and bundler output modes.
    const payload = JSON.parse(unhandledErrorJson, (key, value) =>
      key === 'stack' ? value.split('\n')[0] : value,
    );
    expect(payload).toMatchInlineSnapshot(`
      {
        "cause": {
          "message": "connect ECONNREFUSED 127.0.0.1:5432",
          "name": "Error",
          "stack": "Error: connect ECONNREFUSED 127.0.0.1:5432",
        },
        "errors": [
          {
            "errors": [
              {
                "message": "Replica unavailable",
                "name": "Error",
                "stack": "Error: Replica unavailable",
              },
            ],
            "message": "Failover failed",
            "name": "AggregateError",
            "stack": "AggregateError: Failover failed",
          },
        ],
        "message": "Failed to start the test database",
        "name": "AggregateError",
        "stack": "AggregateError: Failed to start the test database",
      }
    `);
  });

  it('escapes RegExp characters in the repro test name pattern', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'agent-md/reproPattern', '--reporters', 'md'],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);
    expect(cli.stdout).toContain(
      "--testNamePattern 'agent-md > parses foo\\(bar\\)'",
    );
  });

  it('auto-enables md reporter when ANTIGRAVITY_AGENT is set', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'agent-md-pass/many'],
      onTestFinished,
      // Clear other std-env agent signals so detection relies on ANTIGRAVITY_AGENT.
      unsetEnv: [
        ...UNSET_ENV,
        'AI_AGENT',
        'CLAUDECODE',
        'CLAUDE_CODE',
        'REPL_ID',
        'GEMINI_CLI',
        'CODEX_SANDBOX',
        'CODEX_THREAD_ID',
        'OPENCODE',
        'AUGMENT_AGENT',
        'GOOSE_PROVIDER',
        'JUNIE_DATA',
        'JUNIE_SHIM_PATH',
        'COPILOT_AGENT',
        'COPILOT_CLI',
        'CURSOR_AGENT',
        'EDITOR',
        'TERM_PROGRAM',
      ],
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            ANTIGRAVITY_AGENT: '1',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(0);
    expect(cli.stdout).toContain('# Rstest Test Execution Report');
    expect(cli.stdout).not.toContain('Rstest v');
  });

  it('reports flaky tests in summary counts and ## Flaky Tests section', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '-c',
        './rstest.githubActions.flaky.config.mts',
        '--reporters',
        'md',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(0);

    const normalized = normalizeStdout(cli.stdout).replace(
      /runtime: .*/,
      'runtime: "<runtime>"',
    );
    expect(normalized).toMatchInlineSnapshot(`
      "---
      tool: "@rstest/core@<version>"
      timestamp: "<timestamp>"
      runtime: "<runtime>"
      ---

      # Rstest Test Execution Report

      ## Summary

      \`\`\`json
      {
        "status": "passed",
        "counts": {
          "testFiles": 1,
          "failedFiles": 0,
          "tests": 1,
          "failedTests": 0,
          "passedTests": 1,
          "skippedTests": 0,
          "todoTests": 0,
          "flakyTests": 1
        },
        "durationMs": {
          "total": 0,
          "build": 0,
          "tests": 0
        },
        "snapshot": {
          "added": 0,
          "updated": 0,
          "unmatched": 0,
          "removed": 0,
          "unchecked": 0
        }
      }
      \`\`\`

      ## Tests

      ### Passed

      - flaky-fixtures/githubActionsFlaky.test.ts :: passes after retry

      ### Skipped

      None.

      ## Failures

      No test failures reported.

      ## Flaky Tests

      - flaky-fixtures/githubActionsFlaky.test.ts :: passes after retry (retry x1)
        - previousFailure: AssertionError: expected 1 to be 2 // Object.is equality
        - repro:

          \`\`\`bash
          pnpm exec rstest 'flaky-fixtures/githubActionsFlaky.test.ts' --config 'rstest.githubActions.flaky.config.mts' --testNamePattern 'passes after retry'
          \`\`\`

      "
    `);

    // Verify the emitted repro command actually runs and finds the test under
    // the custom config (which the default config excludes).
    const [, reproFile, reproConfig, reproPattern] =
      /pnpm exec rstest '([^']+)' --config '([^']+)' --testNamePattern '([^']+)'/.exec(
        cli.stdout,
      ) ?? [];
    expect(reproFile).toBe('flaky-fixtures/githubActionsFlaky.test.ts');
    expect(reproConfig).toBe('rstest.githubActions.flaky.config.mts');
    expect(reproPattern).toBe('passes after retry');

    const { cli: rerunCli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        reproFile!,
        '--config',
        reproConfig!,
        '--testNamePattern',
        reproPattern!,
        '--reporters',
        'md',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });
    await rerunCli.exec;
    expect(rerunCli.exec.process?.exitCode).toBe(0);
    expect(rerunCli.stdout).toContain(
      '- flaky-fixtures/githubActionsFlaky.test.ts :: passes after retry',
    );
  });

  it('omits ## Flaky Tests when flaky option is false while keeping flakyTests count', async ({
    onTestFinished,
  }) => {
    const tempDir = fs.mkdtempSync(join(os.tmpdir(), 'rstest-md-flaky-'));
    const configPath = join(tempDir, 'rstest.config.mjs');
    fs.writeFileSync(
      configPath,
      `export default {
        root: ${JSON.stringify(__dirname)},
        include: ['flaky-fixtures/githubActionsFlaky.test.ts'],
        retry: 1,
        reporters: [['md', { flaky: false }]],
      };`,
    );
    onTestFinished(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', '-c', configPath],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: {
            AI_AGENT: 'rstest-e2e',
          },
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(0);

    const [, summaryJson = ''] =
      /## Summary\n\n```json\n([\s\S]*?)\n```/.exec(cli.stdout) ?? [];
    expect(JSON.parse(summaryJson).counts.flakyTests).toBe(1);
    expect(cli.stdout).not.toContain('## Flaky Tests');
  });

  it('keeps --root and relative --config consistent and escapes leading-dash config names in repro commands', async ({
    onTestFinished,
  }) => {
    const tempDir = fs.mkdtempSync(join(os.tmpdir(), 'rstest-md-repro-root-'));
    onTestFinished(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    // Package with explicit --root and custom config
    const webDir = join(tempDir, 'packages', 'web');
    fs.mkdirSync(join(webDir, 'tests'), { recursive: true });
    fs.writeFileSync(
      join(webDir, 'custom.config.mjs'),
      "export default { include: ['tests/**/*.test.js'] };",
    );
    fs.writeFileSync(
      join(webDir, 'tests', 'foo.test.js'),
      "import { expect, it } from '@rstest/core';\nit('sample', () => { expect(1).toBe(2); });",
    );

    // Package with explicit --root and auto-discovered default config
    const defaultPkgDir = join(tempDir, 'packages', 'default-pkg');
    fs.mkdirSync(join(defaultPkgDir, 'tests'), { recursive: true });
    fs.writeFileSync(
      join(defaultPkgDir, 'rstest.config.mjs'),
      "export default { include: ['tests/**/*.test.js'] };",
    );
    fs.writeFileSync(
      join(defaultPkgDir, 'tests', 'bar.test.js'),
      "import { expect, it } from '@rstest/core';\nit('default root sample', () => { expect(1).toBe(2); });",
    );

    // Config declaring `root` internally (no CLI `--root`)
    fs.mkdirSync(join(tempDir, 'configs'), { recursive: true });
    fs.writeFileSync(
      join(tempDir, 'configs', 'web.config.mjs'),
      "export default { root: './packages/web', include: ['tests/**/*.test.js'] };",
    );
    fs.mkdirSync(join(tempDir, 'tests'), { recursive: true });
    fs.writeFileSync(
      join(tempDir, 'tests', 'root-override.test.js'),
      "import { expect, it } from '@rstest/core';\nit('root override sample', () => { expect(1).toBe(2); });",
    );

    // Leading-dash config filename at invocation dir
    fs.writeFileSync(
      join(tempDir, '-ci.mjs'),
      "export default { include: ['dash.test.js'] };",
    );
    fs.writeFileSync(
      join(tempDir, 'dash.test.js'),
      "import { expect, it } from '@rstest/core';\nit('dash config sample', () => { expect(1).toBe(2); });",
    );

    // 1. --root + custom config
    const { cli: rootCustomCli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '--root',
        'packages/web',
        '-c',
        'custom.config.mjs',
        '--reporters',
        'md',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: { nodeOptions: { cwd: tempDir } },
    });
    await rootCustomCli.exec;
    expect(rootCustomCli.exec.process?.exitCode).toBe(1);
    expect(rootCustomCli.stdout).toContain(
      "rstest 'tests/foo.test.js' --root 'packages/web' --config 'custom.config.mjs' --testNamePattern sample",
    );

    const { cli: rerunRootCustom } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'tests/foo.test.js',
        '--root',
        'packages/web',
        '--config',
        'custom.config.mjs',
        '--testNamePattern',
        'sample',
        '--reporters',
        'md',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: { nodeOptions: { cwd: tempDir } },
    });
    await rerunRootCustom.exec;
    expect(rerunRootCustom.exec.process?.exitCode).toBe(1);
    expect(rerunRootCustom.stdout).toContain('tests/foo.test.js :: sample');

    // 2. --root + auto-discovered default config (should emit --root without --config)
    const { cli: rootDefaultCli } = await runRstestCli({
      command: 'rstest',
      args: ['run', '--root', 'packages/default-pkg', '--reporters', 'md'],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: { nodeOptions: { cwd: tempDir } },
    });
    await rootDefaultCli.exec;
    expect(rootDefaultCli.exec.process?.exitCode).toBe(1);
    expect(rootDefaultCli.stdout).toContain(
      "rstest 'tests/bar.test.js' --root 'packages/default-pkg' --testNamePattern 'default root sample'",
    );
    expect(rootDefaultCli.stdout).not.toContain('--config');

    // 3. `root` declared inside config (should emit --config relative to cwd without --root)
    const { cli: configRootCli } = await runRstestCli({
      command: 'rstest',
      args: ['run', '-c', 'configs/web.config.mjs', '--reporters', 'md'],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: { nodeOptions: { cwd: tempDir } },
    });
    await configRootCli.exec;
    expect(configRootCli.exec.process?.exitCode).toBe(1);
    expect(configRootCli.stdout).toContain(
      "rstest 'tests/foo.test.js' --config 'configs/web.config.mjs' --testNamePattern sample",
    );
    expect(configRootCli.stdout).not.toContain('--root');

    // 3b. Explicit `--root .` overriding `root` declared inside config
    const { cli: rootDotCli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '--root',
        '.',
        '-c',
        'configs/web.config.mjs',
        '--reporters',
        'md',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: { nodeOptions: { cwd: tempDir } },
    });
    await rootDotCli.exec;
    expect(rootDotCli.exec.process?.exitCode).toBe(1);
    expect(rootDotCli.stdout).toContain(
      "rstest 'tests/root-override.test.js' --root '.' --config 'configs/web.config.mjs' --testNamePattern 'root override sample'",
    );

    // 4. Leading-dash config name (-c ./-ci.mjs -> --config './-ci.mjs')
    const { cli: dashCli } = await runRstestCli({
      command: 'rstest',
      args: ['run', '-c', './-ci.mjs', '--reporters', 'md'],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: { nodeOptions: { cwd: tempDir } },
    });
    await dashCli.exec;
    expect(dashCli.exec.process?.exitCode).toBe(1);
    expect(dashCli.stdout).toContain(
      "rstest 'dash.test.js' --config './-ci.mjs' --testNamePattern 'dash config sample'",
    );

    const { cli: rerunDash } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'dash.test.js',
        '--config',
        './-ci.mjs',
        '--testNamePattern',
        'dash config sample',
        '--reporters',
        'md',
      ],
      onTestFinished,
      unsetEnv: UNSET_ENV,
      options: { nodeOptions: { cwd: tempDir } },
    });
    await rerunDash.exec;
    expect(rerunDash.exec.process?.exitCode).toBe(1);
    expect(rerunDash.stdout).toContain('dash.test.js :: dash config sample');
  });
});
