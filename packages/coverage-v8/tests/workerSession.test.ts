import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import inspector from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInThisContext } from 'node:vm';
import type { NormalizedCoverageOptions } from '@rstest/core';
import { describe, expect, it, rs } from '@rstest/core';
import { CoverageProvider } from '../src/provider';

const createOptions = (
  overrides: Partial<NormalizedCoverageOptions> = {},
): NormalizedCoverageOptions => ({
  enabled: true,
  exclude: [],
  provider: 'v8',
  reporters: [],
  reportsDirectory: 'coverage',
  clean: true,
  reportOnFailure: false,
  allowExternal: false,
  ...overrides,
});

const compileFileScript = (filePath: string, code: string) => {
  writeFileSync(filePath, code);
  return runInThisContext(code, {
    filename: pathToFileURL(filePath).href,
  }) as (value: number) => string;
};

const findFileCoverage = (
  coverageMap: Awaited<ReturnType<CoverageProvider['collect']>>,
  basename: string,
) => {
  const matched = coverageMap
    ?.files()
    .find((file) => file.replace(/\\/g, '/').endsWith(`/${basename}`));
  return matched ? coverageMap?.fileCoverageFor(matched) : undefined;
};

const disableProfilerInExternalSession = async (): Promise<void> => {
  const external = new inspector.Session();
  external.connect();
  try {
    await external.post('Profiler.enable');
    await external.post('Profiler.start');
    await external.post('Profiler.stop');
    await external.post('Profiler.disable');
  } finally {
    external.disconnect();
  }
};

describe('coverage-v8 reused-worker inspector session', () => {
  it('drains gap counts without leaking and restores the fast path after gap Profiler.disable', async ({
    onTestFinished,
  }) => {
    const root = mkdtempSync(join(tmpdir(), 'rstest-v8-worker-session-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const srcDir = join(root, 'src');
    mkdirSync(srcDir, { recursive: true });

    const provider = new CoverageProvider(
      createOptions({ include: ['src/**/*.js'] }),
      root,
    );
    const postSpy = rs.spyOn(inspector.Session.prototype, 'post');
    onTestFinished(() => postSpy.mockRestore());

    const countMethodCalls = (method: string) =>
      postSpy.mock.calls.filter(([called]) => called === method).length;

    const classifyCode = `
(function classify(value) {
  if (value > 2) {
    return 'big';
  }
  return 'small';
})
`;

    // File 1: enables and starts precise coverage, hits only the small branch.
    postSpy.mockClear();
    await provider.init();
    const sharedFile = join(srcDir, 'shared.js');
    const sharedClassify = compileFileScript(sharedFile, classifyCode);
    expect([1, 2].map(sharedClassify)).toEqual(['small', 'small']);
    const file1Map = await provider.collect({ outputModule: false });
    provider.cleanup();

    expect(countMethodCalls('Profiler.startPreciseCoverage')).toBe(1);
    const file1Cov = findFileCoverage(file1Map, 'shared.js');
    expect(Object.values(file1Cov?.f ?? {})).toEqual([2]);
    expect(Object.values(file1Cov?.b ?? {})).toEqual([[0, 2]]);

    // Gap 1 -> 2: post-collect code hits the big branch.
    expect(sharedClassify(10)).toBe('big');

    // File 2: drains the gap count without restarting precise coverage, and
    // compiles the cached mode probe while precise block coverage is active.
    postSpy.mockClear();
    await provider.init();
    expect(sharedClassify(1)).toBe('small');
    const file2Map = await provider.collect({ outputModule: false });
    provider.cleanup();

    expect(countMethodCalls('Profiler.startPreciseCoverage')).toBe(0);
    expect(countMethodCalls('Profiler.takePreciseCoverage')).toBe(2);
    const file2Cov = findFileCoverage(file2Map, 'shared.js');
    expect(Object.values(file2Cov?.f ?? {})).toEqual([1]);
    expect(Object.values(file2Cov?.b ?? {})).toEqual([[0, 1]]);

    // Gap 2 -> 3: external session disables the profiler while the probe is cached.
    // Gap 3 -> 4: external session disables the profiler while the probe is unset.
    // Files 3 and 4 must each recover with one restart; Files 5 and 6 must
    // recompile a fresh probe under precise mode and return to the fast path.
    const expectedStartsByFile = new Map<number, number>([
      [3, 1],
      [4, 1],
      [5, 0],
      [6, 0],
    ]);

    for (const index of [3, 4, 5, 6]) {
      if (index === 3 || index === 4) {
        await disableProfilerInExternalSession();
      }
      postSpy.mockClear();
      await provider.init();
      const basename = `file-${index}.js`;
      const classify = compileFileScript(join(srcDir, basename), classifyCode);
      expect([1, 2, 3, 4, 5].map(classify)).toEqual([
        'small',
        'small',
        'big',
        'big',
        'big',
      ]);
      const coverageMap = await provider.collect({ outputModule: false });
      provider.cleanup();

      expect(countMethodCalls('Profiler.startPreciseCoverage')).toBe(
        expectedStartsByFile.get(index),
      );
      const fileCov = findFileCoverage(coverageMap, basename);
      expect(Object.values(fileCov?.f ?? {})).toEqual([5]);
      expect(Object.values(fileCov?.b ?? {})).toEqual([[3, 2]]);
    }
  });
});
