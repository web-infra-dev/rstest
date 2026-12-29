type PrepareStackTrace = NonNullable<typeof Error.prepareStackTrace>;

export const formatErrorHeader = (error: Error): string => {
  const name = error.name === undefined ? 'Error' : String(error.name);
  const message = error.message === undefined ? '' : String(error.message);
  if (!name) {
    return message;
  }
  if (!message) {
    return name;
  }
  return `${name}: ${message}`;
};

const formatDefaultStackTrace = (
  error: Error,
  stack: NodeJS.CallSite[],
): string => {
  let result = formatErrorHeader(error);
  for (let i = 0; i < stack.length; i += 1) {
    result += `\n    at ${stack[i]}`;
  }
  return result;
};

/**
 * Defers installing source map support until the first stack that may contain
 * a source-mapped frame is formatted, so runs whose errors only originate from
 * provably unmapped frames (native, `node:*` internals, or environment bundles)
 * never load `worker-source-map-support.cjs`.
 *
 * The returned function is meant to be assigned to `Error.prepareStackTrace`.
 * `install` must install the mapped formatter and return the
 * `Error.prepareStackTrace` the installation assigned.
 *
 * A user wrapper may already sit on top of the returned function and delegate
 * to it. Installation assigns the global, so the wrapper is captured first and
 * restored afterwards — it keeps routing stacks through the returned function,
 * which from then on delegates straight to the installed implementation.
 *
 * A failed install is rethrown and forgotten, so the next stack retries instead
 * of degrading every later stack to the bare message.
 */
export const createLazyPrepareStackTrace = (
  install: () => typeof Error.prepareStackTrace,
  shouldUseSourceMaps?: (stack: NodeJS.CallSite[]) => boolean,
): PrepareStackTrace => {
  let installedPrepareStackTrace: typeof Error.prepareStackTrace;
  let installed = false;
  let installing = false;

  const prepare: PrepareStackTrace = (error, stack) => {
    if (shouldUseSourceMaps && !shouldUseSourceMaps(stack)) {
      return formatDefaultStackTrace(error, stack);
    }

    if (!installed && !installing) {
      installing = true;
      try {
        const outer = Error.prepareStackTrace;
        installedPrepareStackTrace = install();
        installed = true;
        // Restore any user wrapper above `prepare`, or keep `prepare` active
        // so `shouldUseSourceMaps` continues bypassing unmapped stacks.
        if (outer && (outer !== prepare || shouldUseSourceMaps !== undefined)) {
          Error.prepareStackTrace = outer;
        }
      } finally {
        installing = false;
      }
    }
    return installedPrepareStackTrace
      ? installedPrepareStackTrace(error, stack)
      : formatDefaultStackTrace(error, stack);
  };

  return prepare;
};
