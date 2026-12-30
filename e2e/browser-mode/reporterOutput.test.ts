import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import {
  runBrowserCli,
  runBrowserCliWithCwd,
  shouldRunHeadedBrowserTests,
} from './utils';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const fixtureDir = join(__dirname, 'fixtures', 'browser-only-reporters');
const jsonPath = join(fixtureDir, '.tmp', 'report.json');
const xmlPath = join(fixtureDir, '.tmp', 'report.xml');

// RFC Phase 3 verification item 2: a browser-only non-watch run now routes
// through core's `finalizeRunCycle`, which flushes output streams after every
// reporter — so file-writing reporters produce complete output (verified: zero
// `flushOutputStreams` references existed in `packages/browser/src`).
describe('browser mode - browser-only reporter output', () => {
  const removeReports = () =>
    fs.rmSync(join(fixtureDir, '.tmp'), { recursive: true, force: true });
  beforeEach(removeReports);
  afterEach(removeReports);

  it('writes complete junit and json reporter files', async () => {
    const { expectExecSuccess } = await runBrowserCliWithCwd(fixtureDir);
    await expectExecSuccess();

    const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    expect(report.tool).toBe('rstest');
    expect(report.status).toBe('passed');
    expect(report.summary.tests).toBe(2);
    expect(report.summary.passedTests).toBe(2);

    const xml = fs.readFileSync(xmlPath, 'utf8');
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    // A truncated file (unflushed stream) would miss the closing tag.
    expect(xml.trimEnd().endsWith('</testsuites>')).toBe(true);
  });

  it('keeps json and md stdout free of Rsbuild build logs in agent runs', async () => {
    const jsonRun = await runBrowserCli('browser-only-reporters', {
      args: ['--reporters=json'],
      unsetEnv: ['RSTEST_NO_AGENT'],
      env: { AI_AGENT: 'rstest-e2e' },
    });
    await jsonRun.expectExecSuccess();

    const report = JSON.parse(jsonRun.cli.stdout);
    expect(report.tool).toBe('rstest');
    expect(report.status).toBe('passed');
    expect(report.summary.passedTests).toBe(2);

    const mdRun = await runBrowserCli('browser-only-reporters', {
      args: ['--reporters=md'],
      unsetEnv: ['RSTEST_NO_AGENT'],
      env: { AI_AGENT: 'rstest-e2e' },
    });
    await mdRun.expectExecSuccess();

    expect(mdRun.cli.stdout.trimStart().startsWith('---\n')).toBe(true);
    expect(mdRun.cli.stdout).not.toContain('build started');
    expect(mdRun.cli.stdout).not.toContain('built in');
  });

  it.runIf(shouldRunHeadedBrowserTests && process.platform !== 'win32')(
    'reports each finished case once when SIGTERM interrupts a headed file',
    async () => {
      const { cli, expectExecFailed } = await runBrowserCliWithCwd(fixtureDir, {
        args: [
          '--browser.headless=false',
          '--browser.screenshotFailures=false',
          '--include=tests/interrupted.fixture.ts',
        ],
      });
      await cli.waitForStdout('ready for browser interruption');
      cli.exec.process!.kill('SIGTERM');
      await expectExecFailed();
      expect(cli.exec.process!.exitCode).toBe(143);
      const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      expect(report.summary).toMatchObject({
        testFiles: 0,
        tests: 1,
        failedTests: 1,
      });
      expect(report.tests).toHaveLength(1);
      const xml = fs.readFileSync(xmlPath, 'utf8');
      expect(xml.match(/<testcase /g)).toHaveLength(1);
      expect(xml).toContain('<failure message="failure before interruption"');
    },
  );
});
