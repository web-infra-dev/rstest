import vm from 'node:vm';

// Keep history in this worker's isolate, across file-scoped VM contexts.
let previousHeap = 0;
let reclaimRate: number | undefined;

export const sampleVmHeap = async (limit: number): Promise<number> => {
  const used = process.memoryUsage().heapUsed;
  const growth = used - previousHeap;
  previousHeap = used;

  // A sudden allocation can be short-lived even if previous collections
  // reclaimed little. Give that file a chance before replacing the worker.
  if (
    used < limit ||
    (reclaimRate !== undefined && reclaimRate < 0.25 && growth < limit / 2)
  ) {
    return used;
  }

  try {
    await vm.measureMemory({ execution: 'eager' });
  } catch {
    // If GC is unavailable, the host can still recycle on the original sample.
    return used;
  }

  const retained = process.memoryUsage().heapUsed;
  previousHeap = retained;
  const rate = (used - retained) / used;
  // Give the latest collection and the worker's prior history equal weight.
  reclaimRate = reclaimRate === undefined ? rate : (reclaimRate + rate) / 2;
  return retained;
};
