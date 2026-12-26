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
import { PgStore } from './src/store.ts';

const store = new PgStore('');
const locker = new pg.Client({ statement_timeout: 3000 });
try {
  await locker.connect();
  await Promise.all([store.init(1), store.init(1)]);
  const first = await store.create({ task: 'resize' });
  const second = await store.create({ task: 'notify' });
  await locker.query('BEGIN');
  await locker.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [first.id]);
  assert.equal((await store.claimNext())?.id, second.id);
  await locker.query('ROLLBACK');
  await store.complete(second.id);
  assert.equal((await store.get(second.id))?.status, 'done');
  assert.equal((await store.claimNext())?.id, first.id);
  assert.equal(await store.claimNext(), null);
} finally {
  await locker.end();
  await store.close();
}
JS
