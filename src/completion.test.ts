import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completeWithRetry } from './completion.js';

test('completion retries the same ID and stops on success', async () => {
  const calls: number[] = [];
  await completeWithRetry({
    async complete(id) {
      calls.push(id);
      if (calls.length === 1) throw new Error('disconnected');
    },
  }, 42, 0);
  assert.deepEqual(calls, [42, 42]);
});

test('persistent completion errors surface after three attempts', async () => {
  let calls = 0;
  const store = { async complete() { throw new Error(`failure ${++calls}`); } };
  await assert.rejects(completeWithRetry(store, 42, 0), /failure 3/);
  assert.equal(calls, 3);
});
