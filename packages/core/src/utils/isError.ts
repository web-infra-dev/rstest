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

export const toError = (err: unknown): Error =>
  isError(err) ? err : new Error(String(err));

const isAggregateError = (error: object): boolean => {
  if (
    error instanceof AggregateError ||
    ('name' in error && error.name === 'AggregateError')
  ) {
    return true;
  }

  // A renamed subclass from another realm still inherits that realm's
  // AggregateError constructor on its prototype chain.
  const seen = new Set<object>();
  for (
    let proto = Object.getPrototypeOf(error);
    proto && !seen.has(proto);
    proto = Object.getPrototypeOf(proto)
  ) {
    if (proto.constructor?.name === 'AggregateError') {
      return true;
    }
    seen.add(proto);
  }
  return false;
};

// AggregateError can originate in a test VM or cross the worker boundary as
// a plain object. Only skip ancestors; siblings may share the same error.
export const getAggregateErrors = (
  error: object,
  ancestors: ReadonlySet<unknown>,
): unknown[] | undefined => {
  try {
    if ('errors' in error && isAggregateError(error)) {
      const members = error.errors;
      if (Array.isArray(members)) {
        return members.filter(
          (member) => member !== error && !ancestors.has(member),
        );
      }
    }
  } catch {
    // User-defined getters can throw while reading the error.
  }
  return undefined;
};
