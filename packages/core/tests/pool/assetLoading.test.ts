import { Rstest } from '../../src/core/rstest';
import { createPool } from '../../src/pool';
import { Pool } from '../../src/pool/pool';
import { createPoolWorker } from '../../src/pool/workers';
import { compressSourceMap } from '../../src/utils/assetFiles';
import { deserializeRuntimeConfig } from '../../src/utils/regexpWireFormat';
import { noopTraceSpan } from '../../src/utils/trace';
import {
  ControlledWorker,
  expectRejection,
  gatedLoadAssets,
  task,
} from './helpers';

rs.mock('../../src/pool/workers', () => ({ createPoolWorker: rs.fn() }));

beforeEach(() => {
  rs.mocked(createPoolWorker)
    .mockClear()
    .mockImplementation(() => new ControlledWorker(true));
});

it('rejects a transport failure during asset loading without sending', async () => {
  const worker = new ControlledWorker(true);
  rs.mocked(createPoolWorker).mockReturnValueOnce(worker);
  const pool = new Pool({
    workerEntry: '',
    maxWorkers: 1,
    minWorkers: 1,
    isolate: false,
  });
  const failure = new Error('transport failed during asset loading');
  const { loadAssets, release } = gatedLoadAssets({
    assetFiles: {},
    sourceMaps: {},
  });
  const rejected = expectRejection(pool.runTest({ ...task(), loadAssets }));
  try {
    await expect
      .poll(() => loadAssets, { interval: 1 })
      .toHaveBeenCalledTimes(1);
    worker.emit('error', failure);
    release();
    const error = await rejected;
    expect(error).toBe(failure);
  } finally {
    release();
    await pool.close();
    await rejected;
  }
});

it('runTests rejects asset loader failures without reporting a worker crash', async () => {
  const context = new Rstest(
    {
      cwd: __dirname,
      command: 'run',
      projects: [],
      initializeReporters: false,
    },
    { pool: { maxWorkers: 1 }, isolate: true },
  );
  const onTestFileResult = rs.fn();
  context.reporters.push({ onTestFileResult });
  const failure = new Error('source map unavailable');
  const getAssetFiles = rs.fn(async () => {
    throw failure;
  });
  const pool = await createPool({ context });
  try {
    await expect(
      pool.runTests({
        entries: [
          {
            testPath: '/first.test.ts',
            distPath: '/first.js',
            chunks: [],
            files: ['/first.js'],
          },
        ],
        assetNames: ['/first.js'],
        getAssetFiles,
        getSourceMaps: async () => ({}),
        setupEntries: [],
        updateSnapshot: 'none',
        project: context.projects[0]!,
        traceSpan: noopTraceSpan,
      }),
    ).rejects.toBe(failure);
    expect(createPoolWorker).toHaveBeenCalledOnce();
    expect(onTestFileResult).not.toHaveBeenCalled();
  } finally {
    await pool.close();
  }
});

it('loads assets only for occupied slots and keeps payloads off queued tasks', async () => {
  const pool = new Pool({
    workerEntry: '',
    maxWorkers: 2,
    minWorkers: 2,
    isolate: false,
  });
  const { loadAssets, release } = gatedLoadAssets({
    assetFiles: { '/entry.js': Buffer.from('entry') },
    sourceMaps: {},
  });
  const tasks = Array.from({ length: 3 }, () => ({ ...task(), loadAssets }));
  const results = tasks.map((item) => pool.runTest(item));
  try {
    await expect
      .poll(() => loadAssets, { interval: 1 })
      .toHaveBeenCalledTimes(2);
    release();
    await Promise.all(results);
    expect(tasks.every((item) => item.options.assets === undefined)).toBe(true);
  } finally {
    release();
    await Promise.allSettled(results);
    await pool.close();
  }
});

it.each([
  { runtime: 'Node', isBun: false },
  { runtime: 'Bun', isBun: true },
])('selects the source map loader for forks on $runtime', async ({ isBun }) => {
  const originalBunVersion = process.versions.bun;
  const worker = new ControlledWorker(true);
  rs.mocked(createPoolWorker).mockReturnValueOnce(worker);

  const rawMap = '{"version":3,"sources":["/first.test.ts"],"mappings":""}';
  const compressedMap = compressSourceMap(rawMap);
  const getSourceMaps = rs.fn(async () => ({ '/first.js': rawMap }));
  const getCompressedSourceMaps = rs.fn(async () => ({
    '/first.js': compressedMap,
  }));

  const context = new Rstest(
    {
      cwd: __dirname,
      command: 'run',
      projects: [],
      initializeReporters: false,
    },
    { pool: { type: 'forks', maxWorkers: 1 }, isolate: true },
  );

  if (isBun) {
    process.versions.bun = originalBunVersion ?? '1.0.0';
  } else {
    Reflect.deleteProperty(process.versions, 'bun');
  }

  const pool = await createPool({ context });
  try {
    await pool.runTests({
      entries: [
        {
          testPath: '/first.test.ts',
          distPath: '/first.js',
          chunks: [],
          files: ['/first.js'],
        },
      ],
      assetNames: ['/first.js'],
      getAssetFiles: async () => ({ '/first.js': Buffer.from('export {};') }),
      getSourceMaps,
      getCompressedSourceMaps,
      setupEntries: [],
      updateSnapshot: 'none',
      project: context.projects[0]!,
      traceSpan: noopTraceSpan,
    });

    const runRequest = worker.send.mock.calls
      .map(([request]) => request)
      .find((request) => request.type === 'run');
    expect(runRequest?.options.assets?.sourceMaps).toEqual({
      '/first.js': isBun ? rawMap : compressedMap,
    });
    expect(
      isBun ? getSourceMaps : getCompressedSourceMaps,
    ).toHaveBeenCalledWith(['/first.js']);
    expect(
      isBun ? getCompressedSourceMaps : getSourceMaps,
    ).not.toHaveBeenCalled();
  } finally {
    await pool.close();
    if (originalBunVersion === undefined) {
      Reflect.deleteProperty(process.versions, 'bun');
    } else {
      process.versions.bun = originalBunVersion;
    }
  }
});

it.each([
  { runtime: 'Node', isBun: false },
  { runtime: 'Bun', isBun: true },
])(
  'round-trips retry.condition and testNamePattern RegExp for forks on $runtime',
  async ({ isBun }) => {
    const originalBunVersion = process.versions.bun;
    const worker = new ControlledWorker(true);
    rs.mocked(createPoolWorker).mockReturnValueOnce(worker);

    const context = new Rstest(
      {
        cwd: __dirname,
        command: 'run',
        projects: [],
        initializeReporters: false,
      },
      {
        pool: { type: 'forks', maxWorkers: 1 },
        isolate: true,
        retry: { count: 2, delay: 10, condition: /transient/i },
        testNamePattern: /smoke/i,
      },
    );

    if (isBun) {
      process.versions.bun = originalBunVersion ?? '1.0.0';
    } else {
      Reflect.deleteProperty(process.versions, 'bun');
    }

    const pool = await createPool({ context });
    try {
      await pool.runTests({
        entries: [
          {
            testPath: '/first.test.ts',
            distPath: '/first.js',
            chunks: [],
            files: ['/first.js'],
          },
        ],
        assetNames: ['/first.js'],
        getAssetFiles: async () => ({ '/first.js': Buffer.from('export {};') }),
        getSourceMaps: async () => ({}),
        setupEntries: [],
        updateSnapshot: 'none',
        project: context.projects[0]!,
        traceSpan: noopTraceSpan,
      });

      const runRequest = worker.send.mock.calls
        .map(([request]) => request)
        .find((request) => request.type === 'run');
      const sentConfig = runRequest!.options.context.runtimeConfig;

      if (isBun) {
        expect(sentConfig.retry).toEqual({
          count: 2,
          delay: 10,
          condition: 'RSTEST_REGEXP:/transient/i',
        });
        expect(sentConfig.testNamePattern).toBe('RSTEST_REGEXP:/smoke/i');
        // Simulate JSON IPC across Bun forks and restore in the worker.
        const decoded = deserializeRuntimeConfig(
          JSON.parse(JSON.stringify(sentConfig)),
        );
        expect(decoded.retry).toEqual({
          count: 2,
          delay: 10,
          condition: /transient/i,
        });
        expect(decoded.testNamePattern).toEqual(/smoke/i);
      } else {
        expect(sentConfig.retry).toEqual({
          count: 2,
          delay: 10,
          condition: /transient/i,
        });
        expect(sentConfig.testNamePattern).toEqual(/smoke/i);
        expect(deserializeRuntimeConfig(sentConfig)).toBe(sentConfig);
      }
    } finally {
      await pool.close();
      if (originalBunVersion === undefined) {
        Reflect.deleteProperty(process.versions, 'bun');
      } else {
        process.versions.bun = originalBunVersion;
      }
    }
  },
);

it.each([
  { isolate: true, isEager: true },
  { isolate: false, isEager: false },
])(
  'sends assets with the task only when isolate is $isolate',
  async ({ isolate, isEager }) => {
    const worker = new ControlledWorker(true);
    rs.mocked(createPoolWorker).mockReturnValueOnce(worker);
    const context = new Rstest(
      {
        cwd: __dirname,
        command: 'run',
        projects: [],
        initializeReporters: false,
      },
      { pool: { type: 'forks', maxWorkers: 1 }, isolate },
    );
    const getAssetFiles = rs.fn(async () => ({
      '/first.js': Buffer.from('export {};'),
    }));
    const pool = await createPool({ context });
    try {
      await pool.runTests({
        entries: [
          {
            testPath: '/first.test.ts',
            distPath: '/first.js',
            chunks: [],
            files: ['/first.js'],
          },
        ],
        assetNames: ['/first.js'],
        getAssetFiles,
        getSourceMaps: async () => ({}),
        setupEntries: [],
        updateSnapshot: 'none',
        project: context.projects[0]!,
        traceSpan: noopTraceSpan,
      });

      const runRequest = worker.send.mock.calls
        .map(([request]) => request)
        .find((request) => request.type === 'run');
      expect(runRequest).toBeDefined();
      expect(runRequest?.options.assets !== undefined).toBe(isEager);
      expect(runRequest?.options.context.workerCacheLimit === undefined).toBe(
        isEager,
      );
      expect(getAssetFiles).toHaveBeenCalledTimes(isEager ? 1 : 0);
    } finally {
      await pool.close();
    }
  },
);
