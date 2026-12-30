import { getAggregateErrors } from '../utils/isError';
import { stringify } from '@vitest/utils/display';
import type { SerializedError, Test, TestOptions } from '../types';
import { formatTitleValue } from './formatTitleValue';

/**
 * Resolve the overloaded trailing arguments of `test` / `it` / `test.each` /
 * `test.for`, which accept two shapes:
 * - `(name, fn, timeout?)` — `arg2` is the test fn, `arg3` an optional numeric timeout.
 * - `(name, options, fn?)` — `arg2` is a `TestOptions` object, `arg3` the test fn.
 *
 * In the function-first shape `arg3` is only accepted as a numeric timeout.
 */
export const resolveTestArgs = <Fn extends (...args: any[]) => any>(
  arg2?: Fn | TestOptions,
  arg3?: Fn | number,
): { fn?: Fn; options: TestOptions } => {
  if (typeof arg2 === 'function') {
    if (arg3 !== undefined && typeof arg3 !== 'number') {
      throw new Error(
        'The third argument must be a number when the second argument is a function. Use (name, fn, timeout) or (name, options, fn).',
      );
    }
    return {
      fn: arg2,
      options: typeof arg3 === 'number' ? { timeout: arg3 } : {},
    };
  }
  return { fn: arg3 as Fn | undefined, options: arg2 ?? {} };
};

const loadDiffModules = async () => {
  const [{ diff }, { format, plugins }] = await Promise.all([
    import('@vitest/utils/diff'),
    import('@vitest/pretty-format'),
  ]);

  return {
    diff,
    format,
    formatPlugins: Object.values(plugins),
  };
};

const ISTANBUL_COVERAGE_HELPER_REFERENCE_ERROR_REGEXP =
  /(?:cov_[A-Za-z0-9_$]+.*\bis not defined\b|\bis not defined\b.*cov_[A-Za-z0-9_$]+)/;

const ISTANBUL_COVERAGE_HELPER_HINT = [
  '',
  'This looks like an Istanbul coverage counter from instrumented code executed outside its original scope or realm.',
  'It can happen when a function is serialized with fn.toString() or executed via page.evaluate, Worker, node:vm, eval, or new Function.',
].join('\n');

const ISTANBUL_COVERAGE_HELPER_WORKAROUND_HINT =
  "Exclude that source file with coverage.exclude, add an Istanbul ignore hint for small isolated snippets, switch to coverage.provider: 'v8' for non-browser tests, or avoid serializing Istanbul-instrumented functions.";

const ISTANBUL_COVERAGE_HELPER_BROWSER_WORKAROUND_HINT =
  'Exclude that source file with coverage.exclude, add an Istanbul ignore hint for small isolated snippets, or avoid serializing Istanbul-instrumented functions.';

const isBrowserModeRuntime = (): boolean => {
  const windowObject = (globalThis as { window?: unknown }).window;

  return (
    typeof windowObject === 'object' &&
    windowObject !== null &&
    '__RSTEST_BROWSER_OPTIONS__' in windowObject
  );
};

const appendIstanbulCoverageHelperHint = (message: string): string => {
  if (
    message.includes('Istanbul coverage counter') ||
    !ISTANBUL_COVERAGE_HELPER_REFERENCE_ERROR_REGEXP.test(message)
  ) {
    return message;
  }

  const workaroundHint = isBrowserModeRuntime()
    ? ISTANBUL_COVERAGE_HELPER_BROWSER_WORKAROUND_HINT
    : ISTANBUL_COVERAGE_HELPER_WORKAROUND_HINT;

  return `${message}${ISTANBUL_COVERAGE_HELPER_HINT}\n${workaroundHint}`;
};

// Re-exported for consumers outside the worker boot path; that path imports
// `./realTimers` directly so it does not pull this module's dependencies.
export { getRealTimers, setRealTimers } from './realTimers';

const printThrownValue = (value: unknown): string => {
  try {
    return stringify(value, 10, { min: true });
  } catch {
    // A getter on the value can throw while it is printed. A fixed message
    // keeps that from failing the whole file.
    return 'The thrown value could not be printed';
  }
};

const readErrorStack = (error: { stack?: unknown }): string | undefined => {
  try {
    return typeof error.stack === 'string' ? error.stack : undefined;
  } catch {
    return undefined;
  }
};

const isErrorLike = (value: unknown): value is { message: string } =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  typeof (value as { message?: unknown }).message === 'string';

/**
 * Serializes errors collected from several sources, such as unhandled
 * rejections or teardown steps.
 */
export const formatTestErrors = async (
  errors: unknown[],
  test?: Test,
  ancestors: ReadonlySet<object> = new Set(),
): Promise<SerializedError[]> => {
  return Promise.all(
    errors.map(async (rawError: any) => {
      // A test can throw any value, not only an `Error`: `Promise.reject()`
      // rejects with `undefined`, and `throw 404` or `throw { code: 1 }` are
      // valid too. Those values have no `message`, so report the value itself.
      const error =
        (typeof rawError === 'object' && rawError !== null) ||
        typeof rawError === 'function'
          ? rawError
          : {};
      const message =
        typeof error.message === 'string'
          ? error.message
          : typeof rawError === 'string'
            ? rawError
            : printThrownValue(rawError);
      const errObj: SerializedError = {
        fullStack: error.fullStack,
        // Some error attributes cannot be enumerated
        message,
        // Reporters read the name and parse the stack as text
        name: typeof error.name === 'string' ? error.name : undefined,
        stack: readErrorStack(error),
      };

      if (typeof error.screenshotComparisonId === 'string') {
        errObj.screenshotComparisonId = error.screenshotComparisonId;
      }

      if (error instanceof TestRegisterError && test?.type === 'case') {
        errObj.message = `Can't nest describe or test inside a test. ${error.message} because it is nested within test '${test.name}'`;
      }

      if (typeof errObj.message === 'string') {
        errObj.message = appendIstanbulCoverageHelperHint(errObj.message);
      }

      if (
        error.showDiff ||
        (error.showDiff === undefined &&
          error.expected !== undefined &&
          error.actual !== undefined)
      ) {
        const expected = error.expected;
        const actual = error.actual;
        const { diff, format, formatPlugins } = await loadDiffModules();

        errObj.diff = diff(expected, actual, {
          expand: false,
        })!;
        errObj.expected =
          typeof expected === 'string'
            ? expected
            : format(expected, { plugins: formatPlugins });
        errObj.actual =
          typeof actual === 'string'
            ? actual
            : format(actual, { plugins: formatPlugins });
      }

      // An error often wraps the one that really went wrong, for example
      // `new Error('Failed to load the user', { cause })`. Keep the chain, so
      // reporters can show the root cause. `ancestors` holds only the errors
      // above this one, which stops a circular chain while two errors of one
      // list can still share a cause.
      try {
        const cause: unknown = error?.cause;
        if (isErrorLike(cause) && cause !== error && !ancestors.has(cause)) {
          errObj.cause = (
            await formatTestError(
              cause,
              undefined,
              new Set(ancestors).add(error),
            )
          )[0];
        }
      } catch {
        // A getter on the cause can throw while it is read. The error is
        // still reported, without its cause.
      }

      const members = getAggregateErrors(error, ancestors);
      if (members) {
        errObj.errors = await formatTestErrors(
          members,
          test,
          new Set(ancestors).add(error),
        );
      }

      return errObj;
    }),
  );
};

/**
 * Serializes one value caught from a test, hook or fixture. Any value can be
 * thrown, an array included, so it is always reported as one error.
 */
export const formatTestError = (
  err: unknown,
  test?: Test,
  ancestors?: ReadonlySet<object>,
): Promise<SerializedError[]> => formatTestErrors([err], test, ancestors);

const formatTemplate = (template: string, param: unknown): string => {
  const isArrayRow = Array.isArray(param);
  const values = isArrayRow ? param : [param];
  let valueIndex = 0;
  // Match both forms in one pass so inserted values are never interpolated.
  // A `$` key is a dotted path of names in any script, so `$café` is read
  // whole and a period that ends the sentence stays outside the key.
  // cspell:ignore sdjifo
  const placeholders =
    /%[sdjifoOc%]|\$([$\p{ID_Continue}]+(?:\.[$\p{ID_Continue}]+)*)/gu;
  let title = '';
  let start = 0;
  for (let match; (match = placeholders.exec(template));) {
    const [specifier, key] = match;
    title += template.slice(start, match.index);
    if (key === undefined) {
      title +=
        specifier === '%%'
          ? '%'
          : formatTitleValue(specifier, values[valueIndex++]);
    } else if (isArrayRow) {
      title += specifier;
    } else {
      const { value, length } = resolveProperty(param, key);
      title += formatTitleValue('$', value);
      // Resume after the actual key: the suffix in `$a和$b` contains another placeholder.
      placeholders.lastIndex = match.index + 1 + length;
    }
    start = placeholders.lastIndex;
  }
  return title + template.slice(start);
};

/**
 * The callback arguments for each row of an `each` table. Whether rows are
 * spread is decided by the whole table, as Jest and Vitest do: only when every
 * row is an array, so an array row of a mixed table reaches the callback as the
 * array itself. `Array.from` densifies a sparse table, so a hole becomes one
 * `undefined` argument instead of a failed spread.
 */
export const resolveEachArgs = (cases: readonly unknown[]): unknown[][] => {
  const rows = Array.from(cases);
  return rows.every(Array.isArray) ? rows : rows.map((row) => [row]);
};

// This mirrors runtime function detection and includes constructors.
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
type RuntimeNameFunction = Function;

export const normalizeName = (name: string | RuntimeNameFunction): string =>
  typeof name === 'string' ? name : name.name || '<anonymous>';

export const formatName = (
  template: string | RuntimeNameFunction,
  param: any[] | Record<string, any>,
  index: number,
): string => {
  if (typeof template !== 'string') {
    return normalizeName(template);
  }

  let templateStr = template;

  if (['%%', '%#', '%$'].some((flag) => templateStr.includes(flag))) {
    // '%%' single percent sign ('%')
    // '%#' match index (0 based) of the test case
    // '%$' match index (1 based) of the test case
    templateStr = templateStr
      .replace(/%%/g, '__rstest_escaped_%__')
      .replace(/%#/g, `${index}`)
      .replace(/%\$/g, `${index + 1}`)
      .replace(/__rstest_escaped_%__/g, '%%');
  }

  return formatTemplate(templateStr, param);
};

function resolveProperty(value: unknown, path: string) {
  let offset = 0;
  for (const key of path.split('.')) {
    const start = offset;
    offset += key.length + 1;
    const parent: Record<string, unknown> | undefined =
      value == null ? undefined : Object(value);
    value = parent?.[key];
    if (value !== undefined) continue;

    // A full key wins even when its value is explicitly undefined.
    const asciiEnd = key.search(/[^\w$]/);
    if (asciiEnd === -1 || (parent && key in parent)) continue;

    // A Proxy can return a value for a key that fails the `in` check.
    // Read each candidate once, starting with the Unicode name in `$naïve$b`.
    const next = key.indexOf('$', asciiEnd);
    if (next !== -1) {
      const name = key.slice(0, next);
      value = parent?.[name];
      if (asciiEnd === 0 || value !== undefined || (parent && name in parent)) {
        return { value, length: start + next };
      }
    }

    // In `$task.ms毫秒和$count`, a missing path must still leave `毫秒和$count`
    // for the template scanner.
    if (asciiEnd === 0) continue;
    const prefix = key.slice(0, asciiEnd);
    value = parent?.[prefix];
    if (next !== -1 || value !== undefined || (parent && prefix in parent)) {
      return { value, length: start + asciiEnd };
    }
  }
  return { value, length: path.length };
}

export function isTemplateStringsArray(
  value: unknown,
): value is TemplateStringsArray {
  return Array.isArray(value) && 'raw' in value && Array.isArray(value.raw);
}

export function parseTemplateTable(
  strings: TemplateStringsArray,
  ...expressions: unknown[]
): Record<string, unknown>[] {
  const raw = strings.join('\0');
  const lines = raw.split('\n').filter((line) => line.trim());

  if (lines.length === 0) return [];

  const headers = lines[0]!
    .split('|')
    .map((h) => h.trim())
    .filter(Boolean);

  if (headers.length === 0) return [];

  const result: Record<string, unknown>[] = [];

  for (let i = 0; i < expressions.length; i += headers.length) {
    const row: Record<string, unknown> = {};
    for (let j = 0; j < headers.length; j++) {
      row[headers[j]!] = expressions[i + j];
    }
    result.push(row);
  }

  return result;
}

export class TestRegisterError extends Error {}

export class TestSkipError extends Error {}

class RstestError extends Error {
  public fullStack?: boolean;
}

export function checkPkgInstalled(name: string): void {
  if (typeof process === 'undefined' || !process.versions?.node) {
    return;
  }

  let resolveFn: ((id: string) => string) | undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const req = Function('return require')();
    resolveFn = req?.resolve?.bind(req);
  } catch {
    resolveFn = undefined;
  }

  if (!resolveFn) {
    return;
  }

  try {
    resolveFn(name);
  } catch (error: any) {
    if (error?.code === 'MODULE_NOT_FOUND') {
      const missingError = new RstestError(
        `Missing dependency "${name}". Please install it first.`,
      );
      missingError.fullStack = true;
      throw missingError;
    }
    throw error;
  }
}
