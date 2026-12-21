import { isMainThread, parentPort } from 'node:worker_threads';
import type { WorkerChannel } from '../workerChannel';
import { ForksChannel } from './forksChannel';
import { ThreadsChannel } from './threadsChannel';

export const channel: WorkerChannel =
  !isMainThread && parentPort !== null
    ? new ThreadsChannel()
    : new ForksChannel();
