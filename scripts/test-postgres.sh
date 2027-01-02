#!/bin/sh
# Run against a private Unix socket with no TCP listener.
set -eu
dir=$(mktemp -d /tmp/queueharbor.XXXXXXXX)
cleanup() {
  if [ -f "$dir/data/postmaster.pid" ]; then
    pg_ctl -D "$dir/data" -m fast -w stop || return
  fi
  rm -rf "$dir"
}
trap cleanup EXIT
initdb -D "$dir/data" -U postgres -A trust --no-locale -E UTF8 >/dev/null
pg_ctl -D "$dir/data" -l "$dir/log" -o "-h '' -k $dir" -w start
PGOPTIONS="-c statement_timeout=5000" PGPORT=5432 PGHOST="$dir" PGUSER=postgres PGDATABASE=postgres node --import tsx --input-type=module <<'JS'
import assert from 'node:assert/strict';
import pg from 'pg';
import { completeWithRetry } from './src/completion.ts';
import { PgStore } from './src/store.ts';

const store = new PgStore('');
const locker = new pg.Client({ statement_timeout: 3000 });
try {
  await locker.connect();
  await Promise.all([store.init(1), store.init(1)]);
  // Simulate a competing startup holding the schema lock.
  await locker.query('BEGIN');
  await locker.query('SELECT pg_advisory_xact_lock(727274)');
  const blocked = new PgStore(`postgresql:///?host=${encodeURIComponent(process.env.PGHOST)}&options=-c%20lock_timeout%3D250ms`);
  try {
    await assert.rejects(blocked.init(1), { code: '55P03' });
    await locker.query('ROLLBACK');
    await blocked.init(1);
  } finally {
    await blocked.close();
  }
  const first = await store.create({ task: 'resize' });
  const second = await store.create({ task: 'notify' });
  await store.complete(first.id);
  assert.deepEqual(await store.get(first.id), first);
  await locker.query('BEGIN');
  await locker.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [first.id]);
  assert.equal((await store.claimNext())?.id, second.id);
  // Only the locked row remains queued. A competing worker must return immediately.
  assert.equal(await store.claimNext(), null);
  await locker.query('ROLLBACK');
  await store.complete(second.id);
  const updatedAt = async () => {
    const result = await locker.query('SELECT updated_at::text FROM jobs WHERE id = $1', [second.id]);
    return result.rows[0].updated_at;
  };
  const completedAt = await updatedAt();
  await store.complete(second.id);
  assert.equal(await updatedAt(), completedAt);
  assert.equal((await store.get(second.id))?.status, 'done');
  assert.equal((await store.claimNext())?.id, first.id);
  assert.equal(await store.claimNext(), null);

  for (const payload of [false, 0, '', ['café', null], { nested: { enabled: false } }]) {
    const job = await store.create(payload);
    assert.deepEqual(job.payload, payload);
    assert.deepEqual(await store.claimNext(), { ...job, status: 'running' });
    await store.complete(job.id);
    assert.deepEqual(await store.get(job.id), { ...job, status: 'done' });
  }

  const pending = await store.create({ task: 'lost-ack' });
  assert.equal((await store.claimNext()).id, pending.id);
  let attempts = 0;
  await completeWithRetry({
    async complete(id) {
      await store.complete(id);
      if (++attempts === 1) throw new Error('response lost after commit');
    },
  }, pending.id, 0);
  assert.equal(attempts, 2);
  assert.equal((await store.get(pending.id)).status, 'done');
  assert.equal(await store.claimNext(), null);

  const batch = await Promise.all([1, 2, 3].map((i) => store.create({ i })));
  const claims = await Promise.all(Array.from({ length: 5 }, () => store.claimNext()));
  const claimed = claims.filter(Boolean);
  assert.equal(claimed.length, batch.length);
  assert.deepEqual(new Set(claimed.map((job) => job.id)), new Set(batch.map((job) => job.id)));
  assert.ok(claimed.every((job) => job.status === 'running'));
  assert.equal(await store.claimNext(), null);

  const recent = [];
  for (let i = 0; i < 100; i++) recent.push(await store.create({ i }));
  assert.deepEqual(await store.list(), recent.reverse());
  assert.deepEqual(await store.list(3), recent.slice(0, 3));
  assert.deepEqual(await store.list(3, recent[2].id), recent.slice(3, 6));
  assert.deepEqual(await store.get(second.id), { ...second, status: 'done' });
  assert.equal(await store.get(2147483647), null);
} finally {
  await locker.end();
  await store.close();
}
JS
