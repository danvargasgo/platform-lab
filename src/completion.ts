import { setTimeout as sleep } from 'node:timers/promises';
import type { JobStore } from './store.js';

// Only retry the idempotent status update. Never repeat the job itself.
export async function completeWithRetry(store: Pick<JobStore, 'complete'>, id: number, delayMs = 250) {
  for (let attempt = 1; ; attempt++) {
    try {
      await store.complete(id);
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await sleep(delayMs * attempt);
    }
  }
}
