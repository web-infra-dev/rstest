import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import nodeModule from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRstest } from '@rstest/core/api';

const [, , pool, marker] = process.argv;
const setup = `
import { appendFileSync, readdirSync } from 'node:fs';
import nodeModule from 'node:module';
import { threadId } from 'node:worker_threads';
const directory = nodeModule.getCompileCacheDir?.();
appendFileSync(${JSON.stringify(marker)}, JSON.stringify({
  directory,
  entries: directory && readdirSync(directory).length,
  worker: [process.pid, threadId],
  inherited: process.env.NODE_COMPILE_CACHE,
}) + '\\n');
`;

const rstest = await createRstest({
  cwd: join(dirname(fileURLToPath(import.meta.url)), 'test'),
  config: {
    include: ['isolate.test.ts', 'stack.test.ts'],
    isolate: true,
    pool: { type: pool, maxWorkers: 1 },
    setupFiles: [
      `data:text/javascript;base64,${Buffer.from(setup).toString('base64')}`,
    ],
  },
});

for (const command of ['run', 'list']) {
  if (command === 'run') {
    assert.equal((await rstest.run()).status, 'passed');
  } else {
    await rstest.listTests();
  }

  // Check before process exit, when the pool's own teardown must have run.
  const results = readFileSync(marker, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(results.length, command === 'run' ? 2 : 4);
  const [first, second] = results.slice(-2);
  assert.notDeepEqual(first.worker, second.worker);
  assert.equal(first.inherited, undefined);
  assert.equal(second.inherited, undefined);
  if (typeof nodeModule.flushCompileCache === 'function') {
    assert.ok(first.directory);
    assert.ok(first.entries > 0);
    assert.equal(second.directory, first.directory);
    assert.ok(!existsSync(dirname(first.directory)));
  } else {
    assert.equal(first.directory, undefined);
    assert.equal(second.directory, undefined);
  }
}
