import type { SerializedError } from '../types';

export function* walkErrorTree(
  error: SerializedError,
  label = '',
): Generator<{ error: SerializedError; label: string }> {
  yield { error, label };
  for (const member of error.errors ?? []) {
    yield* walkErrorTree(member, 'Contained error: ');
  }
  if (error.cause) {
    yield* walkErrorTree(error.cause, 'Caused by: ');
  }
}
