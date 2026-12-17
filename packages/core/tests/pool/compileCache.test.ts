import { existsSync } from 'node:fs';
import nodeModule from 'node:module';
import { Pool } from '../../src/pool/pool';
import { createPoolWorker } from '../../src/pool/workers';
import { ControlledWorker, task } from './helpers';

rs.mock('../../src/pool/workers', () => ({ createPoolWorker: rs.fn() }));

const options = {
  workerEntry: '',
  maxWorkers: 1,
  minWorkers: 0,
  isolate: true,
  prewarm: 'forks',
} as const;

const cacheSettings = [
  'NODE_COMPILE_CACHE',
  'NODE_COMPILE_CACHE_READONLY',
  'NODE_COMPILE_CACHE_PORTABLE',
  'NODE_DISABLE_COMPILE_CACHE',
  'NODE_V8_COVERAGE',
];

beforeEach(() => {
  for (const key of cacheSettings) rs.stubEnv(key, undefined);
  rs.mocked(createPoolWorker)
    .mockClear()
    .mockImplementation(() => new ControlledWorker(true));
});

afterEach(() => {
  rs.unstubAllEnvs();
});

it.each(cacheSettings)(
  'leaves worker startup alone when %s is set',
  async (key) => {
    rs.stubEnv(key, '1');
    const pool = new Pool(options);
    try {
      expect(pool.compileCacheDir).toBeUndefined();
      expect(createPoolWorker).not.toHaveBeenCalled();
      await pool.runTest(task());
      expect(rs.mocked(createPoolWorker).mock.calls[0]![3]).toBeUndefined();
    } finally {
      await pool.close();
    }
  },
);

describe.skipIf(typeof nodeModule.flushCompileCache !== 'function')(
  'isolated worker warmup',
  () => {
    it('claims the prewarmed slot once and shares its directory with the next worker', async () => {
      const pool = new Pool(options);
      try {
        expect(createPoolWorker).toHaveBeenCalledOnce();
        const directory = rs.mocked(createPoolWorker).mock.calls[0]![3];
        expect(directory).toBeTruthy();
        expect(pool.compileCacheDir).toBe(directory);
        await pool.runTest(task());
        expect(createPoolWorker).toHaveBeenCalledOnce();
        await pool.runTest(task());
        expect(createPoolWorker).toHaveBeenCalledTimes(2);
        expect(rs.mocked(createPoolWorker).mock.calls[1]![3]).toBe(directory);
      } finally {
        await pool.close();
      }
    });

    it('stops an unclaimed worker before removing the pool cache', async () => {
      const worker = new ControlledWorker();
      rs.mocked(createPoolWorker).mockReturnValueOnce(worker);
      const pool = new Pool(options);
      const directory = rs.mocked(createPoolWorker).mock.calls[0]![3]!;
      const stop = rs.spyOn(worker, 'stop').mockImplementation(async () => {
        expect(existsSync(directory)).toBe(true);
        worker.kill();
      });
      await Promise.all([pool.close(), pool.close()]);
      expect(stop).toHaveBeenCalledOnce();
      expect(worker.live).toBe(false);
      expect(existsSync(directory)).toBe(false);
    });
  },
);
