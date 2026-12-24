declare global {
  var __chunkEvaluations: string[];
}

/** How often this worker evaluated the emitted chunk with this name. */
export const getEvaluations = (name: string): number =>
  globalThis.__chunkEvaluations.filter((filename) => filename.startsWith(name))
    .length;

/** A computed name resolves from the test file that runs now. */
export const requireByName = (name: string): unknown => require(name);
