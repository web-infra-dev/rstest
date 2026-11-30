export function resolve(specifier, context, nextResolve) {
  if (specifier === '@rsbuild/core') {
    throw new Error(
      'Importing the core entry for cleanup eagerly loaded Rsbuild',
    );
  }
  return nextResolve(specifier, context);
}
