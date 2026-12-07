declare global {
  var rstestMockOriginalExecutions: number | undefined;
}

export const token = (globalThis.rstestMockOriginalExecutions ?? 0) + 1;
globalThis.rstestMockOriginalExecutions = token;

export const getExecutionCount = () => globalThis.rstestMockOriginalExecutions;
