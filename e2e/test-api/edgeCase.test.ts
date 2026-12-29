import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

describe('Test Edge Cases', () => {
  it('no unexpected rpc error about result.expected', async () => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/error.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const logs = cli.stdout.split('\n').filter(Boolean);

    expect(logs.find((log) => log.includes('Error: Symbol('))).toBeFalsy();
  });

  it('should handle error string correctly', async () => {
    const { expectExecFailed, expectStderrLog } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/errorString.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await expectExecFailed();

    expectStderrLog('Unknown Error: aaaa');
  });

  it('prints AggregateError members when the default reporter summary is disabled', async () => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'fixtures/errorAggregate.test.ts',
        '-c',
        'rstest.noSummary.config.mts',
      ],
      options: { nodeOptions: { cwd: __dirname } },
    });
    await expectExecFailed();

    expect(cli.stdout).toContain(
      [
        '    AggregateError',
        '      TypeError: read failed',
        '      Error: close failed',
      ].join('\n'),
    );
    expect(cli.log).not.toContain('Summary of all failing tests');
  });

  it('reports AggregateError members in the terminal and JSON', async () => {
    const args = ['run', 'fixtures/errorAggregate.test.ts'];
    const options = { nodeOptions: { cwd: __dirname } };
    const terminal = await runRstestCli({ command: 'rstest', args, options });
    await terminal.expectExecFailed();
    expect(terminal.cli.stderr).toMatch(/^ {2}TypeError: read failed$/m);
    expect(terminal.cli.stderr).toMatch(/^ {2}Error: close failed$/m);

    const json = await runRstestCli({
      command: 'rstest',
      args: [...args, '--reporters=json'],
      options,
    });
    await json.expectExecFailed();
    const report = JSON.parse(
      json.cli.stdout.slice(json.cli.stdout.indexOf('{')),
    );
    expect(report.tests[0].errors).toMatchObject([
      {
        name: 'AggregateError',
        errors: [
          {
            name: 'TypeError',
            message: 'read failed',
            stack: expect.stringContaining('read failed'),
          },
          {
            name: 'Error',
            message: 'close failed',
            stack: expect.stringContaining('close failed'),
          },
        ],
      },
    ]);
  });

  it('should report thrown values that are not errors', async () => {
    const { cli, expectExecFailed, expectLog, expectStderrLog } =
      await runRstestCli({
        command: 'rstest',
        args: ['run', 'fixtures/errorNonError.test.ts'],
        options: {
          nodeOptions: {
            cwd: __dirname,
          },
        },
      });
    await expectExecFailed();

    expect(cli.stderr).not.toContain('Cannot read properties of');
    expect(cli.stderr).not.toContain('Unhandled Reporter Error');

    expectStderrLog('Unknown Error: undefined');
    expectStderrLog('Unknown Error: null');
    expectStderrLog('Unknown Error: 404');
    expectStderrLog('Unknown Error: {"code": "E_FAIL"}');
    expectStderrLog('Unknown Error: The thrown value could not be printed');
    expectStderrLog(
      'Unknown Error: {"code": "E_FAIL", "stack": ["remote frame"]}',
    );

    // The other tests in the file keep their own results.
    const logs = cli.stdout.split('\n').filter(Boolean);
    expectLog(/Tests 7 failed \| 2 passed/, logs);
  });

  it('should fail when a hook throws an empty array', async () => {
    const { expectExecFailed, expectStderrLog } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/errorEmptyArray.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await expectExecFailed();

    expectStderrLog('Unknown Error: []');
  });

  it('should show fullStack when filtered stack is empty', async () => {
    const { cli, expectExecFailed, expectStderrLog } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/fullStackFallback.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await expectExecFailed();

    expect(cli.stderr).not.toContain('No user error stack found');
    expect(cli.stderr).not.toContain('nativeFrame');
    expectStderrLog('at fallbackFrame (node:internal/rstest_fallback:10:5)');
    expectStderrLog('at hiddenFrame (node:internal/rstest_hidden:20:6)');
  });

  it('should keep a user Error.prepareStackTrace wrapper', async () => {
    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/errorStackWrapper.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await expectExecSuccess();
  });

  it('should print the cause of an error', async () => {
    const { cli, expectExecFailed, expectStderrLog } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/errorCause.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await expectExecFailed();

    expectStderrLog('Error: Failed to load the user');
    expectStderrLog('Caused by: Error: Request failed');
    expectStderrLog('Caused by: TypeError: fetch failed');
    // Each cause points at the line that created it.
    expectStderrLog(/at request \(.*errorCause\.test\.ts:5:\d+\)/);
    expectStderrLog(/at loadUser \(.*errorCause\.test\.ts:13:\d+\)/);

    // A cause whose stack is not text is printed without a stack, and the
    // failures after it are still printed.
    expectStderrLog('Caused by: Unknown Error: API failed');
    expect(cli.stderr).not.toContain('Unhandled Reporter Error');

    // An error without a cause is printed as before.
    expectStderrLog('Error: no cause');
    expect(cli.stderr.match(/Caused by: /g)).toHaveLength(3);
  });

  it('should keep an error whose cause cannot be read', async () => {
    const { cli, expectExecFailed, expectLog, expectStderrLog } =
      await runRstestCli({
        command: 'rstest',
        args: ['run', 'fixtures/errorCauseGetter.test.ts'],
        options: {
          nodeOptions: {
            cwd: __dirname,
          },
        },
      });
    await expectExecFailed();

    expectStderrLog('Error: operation failed');
    expect(cli.stderr).not.toContain('metadata unavailable');

    // The other tests in the file keep their own results.
    const logs = cli.stdout.split('\n').filter(Boolean);
    expectLog(/Tests 1 failed \| 2 passed/, logs);
  });

  it('should hide rstest runtime frames when a module throws while it loads', async () => {
    const { cli, expectExecFailed, expectStderrLog } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/errorOnImport.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await expectExecFailed();

    expectStderrLog('Error: Missing config file');
    expectStderrLog(/at readConfig \(.*throwOnImport\.ts:2:\d+\)/);
    // Source maps name the runtime module `rstest%20runtime`.
    expect(cli.stderr).not.toMatch(/rstest(%20| )runtime/);
  });

  it('test module not found', async () => {
    // Module not found errors should be silent at build time, and throw errors at runtime
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '--config',
        'rstest.moduleNotFound.config.mts',
        'fixtures/moduleNotFound.test.ts',
      ],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await expectExecSuccess();

    const logs = cli.stdout.split('\n').filter(Boolean);

    expect(logs.find((log) => log.includes('Build error'))).toBeFalsy();
    expect(logs.find((log) => log.includes('Module not found'))).toBeFalsy();
    expect(cli.stderr).not.toContain('build failed');
    expect(logs.find((log) => log.includes('Tests 6 passed'))).toBeTruthy();
  });

  it('test module not found codeFrame', async () => {
    const { cli, expectLog } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/moduleNotFound.codeFrame.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await cli.exec;
    const exitCode = cli.exec.process?.exitCode;
    expect(exitCode).toBe(1);

    const logs = cli.stdout.split('\n').filter(Boolean);

    // Module not found error should throw and show code frame correctly
    expectLog('Cannot find module', logs);
    // missing code frame info when module is externaled
    // expectLog("import('aaa')", logs);
  });

  it('should report unhandled style query build errors', async () => {
    const { cli, expectLog } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/lessError.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const logsErr = cli.stderr.split('\n').filter(Boolean);

    // no `× [object Object]`
    expect(logsErr.find((log) => log.includes('[object Object]'))).toBeFalsy();
    expectLog(/To enable support for Less/, logsErr);
  });

  it('only in skip suite', async () => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/onlyInSkip.test.ts', '--allowOnly'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await expectExecSuccess();

    expect(cli.stdout).toContain('Tests 1 passed | 2 skipped');
    expect(cli.stdout).toContain('[test] in level E-A');
    expect(cli.stdout).not.toContain('[test] in level A');
  });

  it('should handle circular reference in error object correctly', async () => {
    const { expectExecFailed, expectStderrLog } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/circularReference.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await expectExecFailed();

    expectStderrLog(/AssertionError: expected .* to deeply equal undefined/);
  });

  it('should not read an error message that ends like a location as a frame', async () => {
    const { cli, expectExecFailed, expectStderrLog } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/errorMessageLocation.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await expectExecFailed();

    expectStderrLog('Error: connect ECONNREFUSED 127.0.0.1:5432');
    // The code frame shows the throw, and the message is not listed as a frame.
    expectStderrLog(
      "> 4 |   throw new Error('connect ECONNREFUSED 127.0.0.1:5432');",
    );
    expectStderrLog(/at connect \(.*errorMessageLocation\.test\.ts:4:9\)/);
    expect(cli.stderr).not.toContain('at Error: connect');
  });

  describe('external CJS source maps and inline snapshot stack parity', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
      for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('maps external CJS sidecar and base64 inline source maps in both external-only and mixed stacks', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'rstest-e2e-ext-sm-'));
      tempDirs.push(dir);
      const pkgDir = join(dir, 'node_modules', 'ext-sm-fixture', 'dist');
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(dir, 'node_modules', 'ext-sm-fixture', 'package.json'),
        JSON.stringify({ name: 'ext-sm-fixture', version: '1.0.0' }),
      );

      // Line 1: `exports.boom = function() { return new Error("..."); };`
      // V8 reports 1-based column 36 (0-based 35) for `new Error(...)`.
      // Map adjacent 0-based columns to distinct targets so an off-by-one column
      // conversion fails: col 35 -> line 42 col 6 (1-based 42:7), col 36 -> line 99 col 0 (1-based 99:1).
      const sidecarMap = {
        version: 3,
        sources: ['../src/sidecarOrigin.ts'],
        names: [],
        mappings: 'mCAyCM,CAyDN',
      };
      const inlineMap = {
        version: 3,
        sources: ['../src/inlineOrigin.ts'],
        names: [],
        mappings: 'mCAyCM,CAyDN',
      };
      writeFileSync(
        join(pkgDir, 'sidecar.cjs.map'),
        JSON.stringify(sidecarMap),
      );
      writeFileSync(
        join(pkgDir, 'sidecar.cjs'),
        'exports.boom = function() { return new Error("sidecar-err"); };\n//# sourceMappingURL=sidecar.cjs.map\n',
      );
      const b64 = Buffer.from(JSON.stringify(inlineMap)).toString('base64');
      writeFileSync(
        join(pkgDir, 'inline.cjs'),
        `exports.boom = function() { return new Error("inline-err"); };\n//# sourceMappingURL=data:application/json;base64,${b64}\n`,
      );

      writeFileSync(
        join(dir, 'ext-sm.test.ts'),
        [
          'import { createRequire } from "node:module";',
          'import { expect, it } from "@rstest/core";',
          'const req = createRequire(import.meta.url);',
          'const sidecar = req("ext-sm-fixture/dist/sidecar.cjs");',
          'const inlineMod = req("ext-sm-fixture/dist/inline.cjs");',
          '',
          'it("maps external-only and mixed stacks for sidecar and base64 inline maps", () => {',
          '  const prev = Error.stackTraceLimit;',
          '  try {',
          '    // External-only stack (limit = 1 excludes bundled caller)',
          '    Error.stackTraceLimit = 1;',
          '    const sOnly = sidecar.boom().stack!;',
          '    const iOnly = inlineMod.boom().stack!;',
          '    expect(sOnly).toContain("sidecarOrigin.ts:42:7");',
          '    expect(iOnly).toContain("inlineOrigin.ts:42:7");',
          '    // Mixed external + bundled caller stack',
          '    Error.stackTraceLimit = 10;',
          '    const sMixed = sidecar.boom().stack!;',
          '    const iMixed = inlineMod.boom().stack!;',
          '    expect(sMixed).toContain("sidecarOrigin.ts:42:7");',
          '    expect(sMixed).toContain("ext-sm.test.ts:18:");',
          '    expect(iMixed).toContain("inlineOrigin.ts:42:7");',
          '    expect(iMixed).toContain("ext-sm.test.ts:19:");',
          '  } finally {',
          '    Error.stackTraceLimit = prev;',
          '  }',
          '});',
        ].join('\n'),
      );

      const { expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run', 'ext-sm.test.ts'],
        options: { nodeOptions: { cwd: dir } },
      });
      await expectExecSuccess();
    });

    it('updates exact call sites for two inline snapshots in one TS file', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'rstest-e2e-inline-snap-'));
      tempDirs.push(dir);
      const testFile = resolve(dir, 'inline-snap.test.ts');
      writeFileSync(
        testFile,
        [
          'import { expect, it } from "@rstest/core";',
          'it("updates both inline snapshots accurately", () => {',
          '  expect({ a: 1 }).toMatchInlineSnapshot();',
          '  expect({ b: 2 }).toMatchInlineSnapshot();',
          '});',
        ].join('\n'),
      );

      const { expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run', 'inline-snap.test.ts', '-u'],
        options: { nodeOptions: { cwd: dir } },
      });
      await expectExecSuccess();

      const updated = readFileSync(testFile, 'utf-8');
      expect(updated).toContain('expect({ a: 1 }).toMatchInlineSnapshot(`');
      expect(updated).toContain('expect({ b: 2 }).toMatchInlineSnapshot(`');
      expect(updated).toContain('"a": 1');
      expect(updated).toContain('"b": 2');

      // Re-run without -u to prove the generated inline snapshots match cleanly.
      const verifyRun = await runRstestCli({
        command: 'rstest',
        args: ['run', 'inline-snap.test.ts'],
        options: { nodeOptions: { cwd: dir } },
      });
      await verifyRun.expectExecSuccess();
    });

    it('keeps source maps for cross-file callbacks in reused isolate: false workers', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'rstest-e2e-reuse-sm-'));
      tempDirs.push(dir);

      const createPeerTest = (fileName: string) =>
        [
          'import { expect, it } from "@rstest/core";',
          'type SharedHolder = { fileName: string; captureStack: () => string };',
          'const key = "__rstest_cross_file_sm_holder__";',
          `it("maps shared callback stack from ${fileName}", () => {`,
          '  const holder = (globalThis as Record<string, SharedHolder | undefined>)[key];',
          '  if (!holder) {',
          '    const captureStack = () => {',
          '      return new Error("cross-file-sm").stack!;',
          '    };',
          `    const entry: SharedHolder = { fileName: ${JSON.stringify(fileName)}, captureStack };`,
          '    (globalThis as Record<string, SharedHolder | undefined>)[key] = entry;',
          '    expect(captureStack()).toMatch(new RegExp(`${entry.fileName.replaceAll(".", "\\\\.")}:8:`));',
          '  } else {',
          '    expect(holder.captureStack()).toMatch(new RegExp(`${holder.fileName.replaceAll(".", "\\\\.")}:8:`));',
          '  }',
          '});',
        ].join('\n');

      writeFileSync(
        join(dir, 'peerA.test.ts'),
        createPeerTest('peerA.test.ts'),
      );
      writeFileSync(
        join(dir, 'peerB.test.ts'),
        createPeerTest('peerB.test.ts'),
      );

      const { expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          '--isolate',
          'false',
          '--pool.maxWorkers',
          '1',
          'peerA.test.ts',
          'peerB.test.ts',
        ],
        options: { nodeOptions: { cwd: dir } },
      });
      await expectExecSuccess();
    });
  });
});
