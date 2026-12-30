import { AsyncLocalStorage } from 'node:async_hooks';
import type { CurrentTaskInfo } from '../../types';
import type { TaskContext } from './taskContext';

// One storage per worker, not per file. Without AsyncContextFrame (the default
// since Node 24), Node copies every storage that has run into each new async
// resource, so promises would get slower with every file a reused worker runs.
const storage = new AsyncLocalStorage<{
  owner: TaskContext;
  task?: CurrentTaskInfo;
}>();

// A callback can outlive its file, including during the gap between two tasks.
// Retain the identity of the owner, not the current worker's fallback task.
const completedFiles = new WeakSet<TaskContext>();

export const markFileCompleted = (context: TaskContext): void => {
  completedFiles.add(context);
};

export const isFromCompletedFile = (): boolean => {
  const store = storage.getStore();
  return store !== undefined && completedFiles.has(store.owner);
};

export const runWithFileTaskContext = async <T>(
  context: TaskContext,
  run: () => Promise<T>,
): Promise<T> => {
  try {
    return await storage.run({ owner: context }, run);
  } finally {
    markFileCompleted(context);
  }
};

export const createNodeTaskContext = (): TaskContext => {
  let fallback: CurrentTaskInfo | undefined;

  const taskContext: TaskContext = {
    getCurrent: () => {
      const store = storage.getStore();
      // Async work left over from another file still carries that file's task.
      return store?.owner === taskContext ? (store.task ?? fallback) : fallback;
    },
    run: (task, fn) => storage.run({ owner: taskContext, task }, fn),
    setFallback: (task) => {
      fallback = task;
    },
  };

  return taskContext;
};
