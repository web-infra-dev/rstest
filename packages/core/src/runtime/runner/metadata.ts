import type { TaskMeta, TaskMetaValue } from '../../types';

const cloneTaskMetaValue = (value: TaskMetaValue): TaskMetaValue => {
  if (Array.isArray(value)) {
    return value.map(cloneTaskMetaValue);
  }

  if (value !== null && typeof value === 'object') {
    const cloned: Record<string, TaskMetaValue> = {};
    for (const key of Object.keys(value)) {
      cloned[key] = cloneTaskMetaValue(value[key]!);
    }
    return cloned;
  }

  return value;
};

export const cloneTaskMeta = (meta?: TaskMeta): TaskMeta => {
  const cloned: TaskMeta = {};
  if (!meta) return cloned;

  for (const key of Object.keys(meta)) {
    cloned[key] = cloneTaskMetaValue(meta[key]!);
  }
  return cloned;
};

export const mergeTaskMeta = (
  inherited: TaskMeta | undefined,
  local: TaskMeta | undefined,
): TaskMeta => {
  // Registration already deep-cloned the local metadata for this task.
  if (local && (!inherited || Object.keys(inherited).length === 0)) {
    return local;
  }
  return { ...cloneTaskMeta(inherited), ...local };
};
