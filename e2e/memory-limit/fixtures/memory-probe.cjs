const { appendFileSync } = require('node:fs');
const { threadId } = require('node:worker_threads');

const memoryUsage = process.memoryUsage;
const record = (metric) => {
  appendFileSync(
    process.env.RSTEST_MEMORY_SAMPLE_LOG,
    `${process.pid}:${threadId}\t${metric}\n`,
  );
};

// Script the initial and post-GC readings per worker. Keep real GC calls
// observable independently of the Node version's heap size and GC timing.
const heapMiB = process.env.RSTEST_HEAP_MIB?.split(',').map(Number);
let index = 0;
const vm = require('node:vm');
const measureMemory = vm.measureMemory;
vm.measureMemory = (options) => {
  record('gc');
  if (process.env.RSTEST_GC_FAILURE) {
    return Promise.reject(new Error('GC unavailable'));
  }
  return measureMemory(options);
};
require('node:module').syncBuiltinESMExports();

process.memoryUsage = Object.assign(
  () => {
    record('heapUsed');
    const usage = memoryUsage();
    if (heapMiB) {
      usage.heapUsed = heapMiB[index++ % heapMiB.length] * 1024 * 1024;
    }
    return usage;
  },
  {
    rss: () => {
      record('rss');
      return memoryUsage.rss();
    },
  },
);
