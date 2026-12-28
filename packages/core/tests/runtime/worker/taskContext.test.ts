import { describe, expect, it } from '@rstest/core';
import type { CurrentTaskInfo } from '../../../src/types';
import { createNodeTaskContext } from '../../../src/runtime/worker/taskContext.node';

const createTask = (taskName: string): CurrentTaskInfo => ({
  taskId: taskName,
  taskName,
  taskType: 'case',
  testPath: `/${taskName}.test.ts`,
});

describe('createNodeTaskContext', () => {
  // A reused worker creates one context per file, and async work can outlive
  // the file that started it.
  it('does not expose the task of another context to late async work', async () => {
    const first = createNodeTaskContext();
    const second = createNodeTaskContext();
    const firstTask = createTask('first');
    const secondTask = createTask('second');
    const fallback = createTask('fallback');

    let releaseLateWork = () => {};
    const blocked = new Promise<void>((resolve) => {
      releaseLateWork = resolve;
    });
    let lateWork: Promise<unknown> | undefined;
    await first.run(firstTask, async () => {
      lateWork = blocked.then(() => {
        const withoutFallback = second.getCurrent();
        second.setFallback(fallback);
        return [first.getCurrent(), withoutFallback, second.getCurrent()];
      });
    });

    await second.run(secondTask, async () => {
      releaseLateWork();
      expect(await lateWork).toEqual([firstTask, undefined, fallback]);
      expect(second.getCurrent()).toBe(secondTask);
      expect(first.getCurrent()).toBeUndefined();
    });
    expect(second.getCurrent()).toBe(fallback);
  });
});
