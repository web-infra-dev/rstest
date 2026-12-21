let vmCompilationCacheDisabled = false;

export const disableVmCompilationCache = (): void => {
  if (vmCompilationCacheDisabled) {
    return;
  }
  // V8's isolate-wide compilation cache is unbounded and retains scripts from
  // every disposed Context. VM pools use the bounded worker cache instead.
  process
    .getBuiltinModule('node:v8')
    .setFlagsFromString('--no-compilation-cache');
  vmCompilationCacheDisabled = true;
};
