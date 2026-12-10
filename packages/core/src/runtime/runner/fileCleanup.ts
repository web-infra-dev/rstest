import type { RawTestFileResult } from '../../types';
import { type CleanupRegistry, createCleanupRegistry } from './cleanupRegistry';

const fileCleanupRegistry = createCleanupRegistry(
  Symbol.for('rstest.file.cleanup.registry'),
);

export const registerFileCleanup: CleanupRegistry['register'] =
  fileCleanupRegistry.register;
export const takeFileCleanups: CleanupRegistry['take'] =
  fileCleanupRegistry.take;

export const createFileCleanupTimeoutResult = ({
  message,
  projectName,
  result,
  testPath,
}: {
  message: string;
  projectName: string;
  result?: RawTestFileResult;
  testPath: string;
}): RawTestFileResult => {
  const error = new Error(message);
  return {
    ...(result ?? {
      name: '',
      project: projectName,
      results: [],
      testId: `file:${testPath}`,
      testPath,
    }),
    status: 'failed',
    errors: [
      ...(result?.errors ?? []),
      {
        fullStack: true,
        message: error.message,
        name: error.name,
        stack: error.stack,
      },
    ],
  };
};
