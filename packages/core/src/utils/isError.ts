// Error constructors differ across test VMs and browser frames.
export const isError = (value: unknown): value is Error => {
  const tag = Object.prototype.toString.call(value);
  return (
    tag === '[object Error]' ||
    tag === '[object Exception]' ||
    tag === '[object DOMException]' ||
    value instanceof Error
  );
};

// AggregateError can originate in a test VM or cross the worker boundary as
// a plain object. Only skip ancestors; siblings may share the same error.
export const getAggregateErrors = (
  error: object,
  ancestors: ReadonlySet<unknown>,
): unknown[] | undefined => {
  const value = error as { name?: string; errors?: unknown };
  try {
    if (!(error instanceof AggregateError) && value.name !== 'AggregateError') {
      return undefined;
    }
    const members = value.errors;
    if (Array.isArray(members)) {
      return members.filter(
        (member) => member !== error && !ancestors.has(member),
      );
    }
  } catch {
    // User-defined getters can throw while reading the error.
  }
  return undefined;
};
