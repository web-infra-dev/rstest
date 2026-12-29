import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const fixtureRoot = join(__dirname, 'fixtures');
const domFixtureRoot = join(__dirname, '../dom/fixtures');

type PhaseSlice = {
  name: string;
  cat?: string;
  ph?: string;
  dur?: number;
  args?: { testPath?: string };
};

const readTracePhases = async (
  stdout: string,
  onTestFinished: (fn: () => Promise<void>) => void,
): Promise<Map<string, Array<{ name: string; dur: number }>>> => {
  const tracePath = stdout.match(/Perfetto trace file:\s*(.*\.json)/)?.[1];
  expect(tracePath).toBeTruthy();
  onTestFinished(async () => {
    await rm(tracePath!, { force: true });
    await rm(tracePath!.replace(/\.json$/, '.summary.md'), { force: true });
  });

  const trace = JSON.parse(await readFile(tracePath!, 'utf-8')) as {
    traceEvents: PhaseSlice[];
  };
  const phasesByFile = new Map<string, Array<{ name: string; dur: number }>>();
  for (const event of trace.traceEvents) {
    if (
      event.cat !== 'phase' ||
      event.ph !== 'X' ||
      typeof event.dur !== 'number' ||
      typeof event.args?.testPath !== 'string'
    ) {
      continue;
    }
    const phases = phasesByFile.get(event.args.testPath) ?? [];
    phases.push({ name: event.name, dur: event.dur });
    phasesByFile.set(event.args.testPath, phases);
  }
  return phasesByFile;
};

describe('performance trace', () => {
  it('records host-side spans', async () => {
    await rm(join(fixtureRoot, '.rstest'), { recursive: true, force: true });

    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'basic.test.ts', '--trace'],
      options: {
        nodeOptions: {
          cwd: fixtureRoot,
          env: { DEBUG: 'rstest:memory' },
        },
      },
    });

    await expectExecSuccess();

    const tracePath = cli.stdout.match(
      /Perfetto trace file:\s*(.*\.json)/,
    )?.[1];
    expect(tracePath).toBeTruthy();

    const trace = JSON.parse(await readFile(tracePath!, 'utf-8')) as {
      traceEvents: Array<{ name: string; cat?: string }>;
    };
    const hostEventNames = trace.traceEvents
      .filter((event) => event.cat === 'host')
      .map((event) => event.name);

    expect(hostEventNames).toContain('host:get-rsbuild-stats');
    expect(hostEventNames).toContain('host:build-task');
    expect(hostEventNames).toContain('host:get-assets-by-entry');
    expect(hostEventNames).toContain('host:pool-run-test');
    const memoryPath = cli.stdout.match(/RSS trace file: (.+\.jsonl)/)?.[1];
    expect(memoryPath).toBeTruthy();
    const memory = (await readFile(memoryPath!, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(memory[0].event).toBe('start');
    expect(memory.at(-1).event).toBe('stop');
    for (const name of [
      'host:build-task',
      'host:get-assets-by-entry',
      'host:pool-run-test',
    ]) {
      expect(memory.some((r) => r.name === name)).toBe(false);
    }
  });

  it.for(['vmThreads', 'vmForks'] as const)(
    'attributes VM environment setup to envSetup under %s',
    async (pool, { onTestFinished }) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          'test/storage.test.ts',
          'test/timers.test.ts',
          '--testEnvironment',
          'jsdom',
          '--pool',
          pool,
          '--pool.maxWorkers',
          '1',
          '--trace',
        ],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: domFixtureRoot,
          },
        },
      });

      await expectExecSuccess();

      const phasesByFile = await readTracePhases(cli.stdout, onTestFinished);
      expect(phasesByFile.size).toBe(2);

      let totalEnvSetupUs = 0;
      for (const phases of phasesByFile.values()) {
        const envSetupSlices = phases.filter((p) => p.name === 'envSetup');
        expect(envSetupSlices).toHaveLength(1);
        expect(phases.slice(0, 4).map((p) => p.name)).toEqual([
          'prepare',
          'envSetup',
          'prepare',
          'load',
        ]);
        totalEnvSetupUs += envSetupSlices[0]!.dur;
      }

      expect(totalEnvSetupUs).toBeGreaterThan(0);
    },
  );

  it('closes envSetup when VM environment setup throws', async ({
    onTestFinished,
  }) => {
    const tempDir = await mkdtemp(join(tmpdir(), 'rstest-vm-envsetup-err-'));
    onTestFinished(() => rm(tempDir, { recursive: true, force: true }));
    const configPath = join(tempDir, 'rstest.config.mjs');
    await writeFile(
      configPath,
      `export default {
  testEnvironment: {
    name: 'jsdom',
    options: { url: 'not-a-valid-url' },
  },
};\n`,
    );

    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'test/storage.test.ts',
        '--config',
        configPath,
        '--pool',
        'vmThreads',
        '--pool.maxWorkers',
        '1',
        '--trace',
      ],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: domFixtureRoot,
        },
      },
    });

    await expectExecFailed();

    const phasesByFile = await readTracePhases(cli.stdout, onTestFinished);
    expect(phasesByFile.size).toBe(1);
    const [phases] = phasesByFile.values();
    expect(phases!.map((p) => p.name)).toEqual([
      'prepare',
      'envSetup',
      'prepare',
      'teardown',
    ]);
  });
});
