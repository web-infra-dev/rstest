import type { CurrentTaskInfo } from '../../types';
import type { TaskContext } from './taskContext';

// Browser fallback: tracks active tasks on a stack instead of AsyncLocalStorage.
// While multiple concurrent tasks overlap, attribution is still ambiguous, so
// concurrent callers must not rely on task-specific identity; once overlapping
// tasks finish in any order, removing each task restores the enclosing scope.
export const createBrowserTaskContext = (): TaskContext => {
  const activeTasks: CurrentTaskInfo[] = [];
  let fallback: CurrentTaskInfo | undefined;

  return {
    getCurrent: () =>
      activeTasks.length > 0 ? activeTasks[activeTasks.length - 1] : fallback,
    run: async (task, fn) => {
      activeTasks.push(task);
      try {
        return await fn();
      } finally {
        const index = activeTasks.lastIndexOf(task);
        if (index >= 0) {
          activeTasks.splice(index, 1);
        }
      }
    },
    setFallback: (task) => {
      fallback = task;
    },
  };
};
