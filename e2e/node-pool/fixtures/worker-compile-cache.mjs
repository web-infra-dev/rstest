import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import nodeModule from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRstest } from '@rstest/core/api';

const [, , pool, marker] = process.argv;
const setup = `
import { appendFileSync, readdirSync, writeFileSync } from 'node:fs';
import nodeModule from 'node:module';
import { threadId } from 'node:worker_threads';
const directory = nodeModule.getCompileCacheDir?.();
const marker = ${JSON.stringify(marker)};
const entries = directory && readdirSync(directory).length;
if (directory && nodeModule.flushCompileCache) {
  // A cache miss makes a read-only worker distinguishable from a warm writer.
  const probe = marker + '-' + process.pid + '-' + threadId + '.cjs';
  writeFileSync(probe, 'module.exports = 42;');
  nodeModule.createRequire(probe)(probe);
  nodeModule.flushCompileCache();
}
appendFileSync(marker, JSON.stringify({
  directory,
  entries,
  wrote: directory && readdirSync(directory).length > entries,
  readOnly: process.env.NODE_COMPILE_CACHE_READONLY,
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

const [major, minor] = process.versions.node.split('.').map(Number);
const supportsReadOnly = major > 26 || (major === 26 && minor >= 8);
const userCache = join(dirname(marker), 'user-cache');
for (const command of ['run', 'list', 'user-cache']) {
  if (command === 'user-cache') process.env.NODE_COMPILE_CACHE = userCache;
  if (command !== 'list') {
    assert.equal((await rstest.run()).status, 'passed');
  } else {
    await rstest.listTests();
  }

  // Check before process exit, when the pool's own teardown must have run.
  const results = readFileSync(marker, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(
    results.length,
    command === 'run' ? 2 : command === 'list' ? 4 : 6,
  );
  const [first, second] = results.slice(-2);
  assert.notDeepEqual(first.worker, second.worker);
  for (const result of [first, second]) {
    assert.equal(result.readOnly, undefined);
    assert.equal(result.inherited, process.env.NODE_COMPILE_CACHE);
  }
  if (command === 'user-cache') {
    if (nodeModule.flushCompileCache) {
      assert.equal(first.directory, second.directory);
      assert.ok(first.directory.startsWith(userCache));
      assert.ok(existsSync(first.directory));
      assert.ok(first.wrote && second.wrote);
    }
  } else if (
    nodeModule.flushCompileCache &&
    (pool === 'forks' || supportsReadOnly)
  ) {
    assert.ok(first.wrote);
    assert.equal(second.wrote, !supportsReadOnly);
    assert.ok(first.directory);
    assert.ok(first.entries > 0);
    assert.equal(second.directory, first.directory);
    assert.ok(!existsSync(dirname(first.directory)));
  } else {
    assert.equal(first.directory, undefined);
    assert.equal(second.directory, undefined);
  }
}
