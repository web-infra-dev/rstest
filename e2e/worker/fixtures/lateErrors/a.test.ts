import { it } from '@rstest/core';
import { runInSharedWorker } from './shared';

it('shares a worker', runInSharedWorker);
