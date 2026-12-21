import type { SerializedError } from '../types';

export function* walkErrorTree(
  error: SerializedError,
  label = '',
  indent = '',
): Generator<{ error: SerializedError; label: string; indent: string }> {
  yield { error, label, indent };
  for (const member of error.errors ?? []) {
    yield* walkErrorTree(member, '', `${indent}  `);
  }
  if (error.cause) {
    yield* walkErrorTree(error.cause, 'Caused by: ', indent);
  }
}
