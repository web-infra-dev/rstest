import assert from 'node:assert/strict';
import vm from 'node:vm';

const { compileFunction } = vm;
vm.compileFunction = (code, params, options) => {
  const fn = compileFunction(code, params, options);
  if (options?.parsingContext && options.cachedData) {
    assert.ok(options.cachedData.buffer instanceof ArrayBuffer);
    assert.equal(fn.cachedDataRejected, false);
    process.stdout.write('REUSED_WORKER_BYTECODE\n');
  }
  return fn;
};
