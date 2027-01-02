import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from './app.js';
import { MemoryStore } from './store.js';

test('health returns ok', async () => {
  const app = buildApp(new MemoryStore());
  const res = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: 'ok' });
});

test('database outages affect readiness while the process stays live', async (t) => {
  const store = new MemoryStore();
  let available = false;
  store.ping = async () => {
    if (!available) throw new Error('down');
  };
  const app = buildApp(store);
  t.after(() => app.close());

  const outage = await app.inject({ method: 'GET', url: '/ready' });
  assert.equal(outage.headers['cache-control'], 'no-store');
  assert.equal(outage.statusCode, 503);
  assert.deepEqual(outage.json(), { status: 'database unavailable' });

  const live = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(live.statusCode, 200);

  available = true;
  const recovered = await app.inject({ method: 'GET', url: '/ready' });
  assert.equal(recovered.headers['cache-control'], 'no-store');
  assert.equal(recovered.statusCode, 200);
  assert.deepEqual(recovered.json(), { status: 'ready' });
});

test('creating and listing jobs', async () => {
  const app = buildApp(new MemoryStore());
  const created = await app.inject({ method: 'POST', url: '/jobs', payload: { task: 'resize' } });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().status, 'queued');

  const list = await app.inject({ method: 'GET', url: '/jobs' });
  assert.equal(list.json().length, 1);
});

test('creating a job without a body fails', async () => {
  const app = buildApp(new MemoryStore());
  const res = await app.inject({ method: 'POST', url: '/jobs' });
  assert.equal(res.statusCode, 400);
});

test('metrics count requests by route pattern and leave out /metrics itself', async (t) => {
  const app = buildApp(new MemoryStore());
  t.after(() => app.close());
  await app.inject({ method: 'GET', url: '/jobs/123' });
  await app.inject({ method: 'GET', url: '/jobs/456' });
  await app.inject({ method: 'GET', url: '/jobs' });
  await app.inject({ method: 'POST', url: '/jobs' });
  await app.inject({ method: 'GET', url: '/nope' });

  // A scrape can only appear in the metrics after its response completes.
  await app.inject({ method: 'GET', url: '/metrics' });
  const res = await app.inject({ method: 'GET', url: '/metrics' });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'] as string, /text\/plain/);
  assert.match(res.body, /http_request_duration_seconds_count\{method="GET",route="\/jobs",status_code="200"\} 1/);
  assert.match(res.body, /http_request_duration_seconds_count\{method="POST",route="\/jobs",status_code="400"\} 1/);
  assert.match(res.body, /http_request_duration_seconds_count\{method="GET",route="\/jobs\/:id",status_code="404"\} 2$/m);
  assert.doesNotMatch(res.body, /route="\/jobs\/\d+/);
  assert.match(res.body, /route="unmatched",status_code="404"/);
  assert.doesNotMatch(res.body, /route="\/metrics"/);
  assert.match(res.body, /process_cpu_user_seconds_total/);
});

test('workers claim jobs in order and complete them independently', async () => {
  const store = new MemoryStore();
  const { id: firstId } = await store.create({ a: 1 });
  const { id: secondId } = await store.create({ a: 2 });

  const first = await store.claimNext();
  assert.equal(first?.id, firstId);
  assert.equal(first?.status, 'running');

  const second = await store.claimNext();
  assert.equal(second?.id, secondId);
  await store.complete(firstId);
  assert.deepEqual(
    (await store.list()).map(({ id, status }) => ({ id, status })),
    [
      { id: secondId, status: 'running' },
      { id: firstId, status: 'done' },
    ],
  );
  assert.equal(await store.claimNext(), null);
});

test('GET /jobs lists the newest 100 jobs without changing claim order', async (t) => {
  const store = new MemoryStore();
  const app = buildApp(store);
  t.after(() => app.close());
  const ids: number[] = [];
  for (let i = 0; i < 101; i++) {
    ids.push((await store.create({ i })).id);
  }

  const res = await app.inject({ method: 'GET', url: '/jobs' });
  assert.equal(res.statusCode, 200);
  const jobs = res.json<Array<{ id: number }>>();
  assert.deepEqual(jobs.map((job) => job.id), ids.slice(1).reverse());
  assert.equal((await store.claimNext())?.id, ids[0]);
});

test('POST /jobs rejects null but preserves falsy JSON values', async (t) => {
  const store = new MemoryStore();
  const app = buildApp(store);
  t.after(() => app.close());
  const submit = (value: unknown) => app.inject({
    method: 'POST',
    url: '/jobs',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify(value),
  });

  const rejected = await submit(null);
  assert.equal(rejected.statusCode, 400);
  assert.deepEqual(await store.list(), []);

  for (const value of [false, 0, '']) {
    const created = await submit(value);
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().payload, value);
  }
});

test('MemoryStore isolates stored jobs from caller mutations', async () => {
  const store = new MemoryStore();
  const payload = { options: { width: 100 } };
  const created = await store.create(payload);
  payload.options.width = 200;
  created.status = 'done';

  const [listed] = await store.list();
  assert.equal(listed.status, 'queued');
  assert.deepEqual(listed.payload, { options: { width: 100 } });
  listed.status = 'done';

  const claimed = await store.claimNext();
  assert.ok(claimed);
  await store.complete(claimed.id);
  assert.equal(claimed.status, 'running');
  assert.equal((await store.list())[0].status, 'done');
});

test('job endpoints keep database errors out of responses', async (t) => {
  const store = new MemoryStore();
  const fail = async () => { throw new Error('internal database detail'); };
  store.create = store.list = store.get = fail;
  const app = buildApp(store);
  t.after(() => app.close());

  for (const res of [
    await app.inject("/jobs/1"),
    await app.inject({ method: 'GET', url: '/jobs' }),
    await app.inject({ method: 'POST', url: '/jobs', payload: { task: 'resize' } }),
  ]) {
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.json(), { error: 'Internal server error' });
  }
  const invalid = await app.inject({
    method: 'POST', url: '/jobs', headers: { 'content-type': 'application/json' }, payload: '{',
  });
  assert.equal(invalid.statusCode, 400);
});

test('request metrics stay isolated across app instances', async (t) => {
  const first = buildApp(new MemoryStore());
  const second = buildApp(new MemoryStore());
  t.after(() => first.close());
  t.after(() => second.close());

  await first.inject({ method: 'GET', url: '/health' });
  await second.inject({ method: 'GET', url: '/jobs' });
  const scrape = async (app: typeof first) =>
    (await app.inject({ method: 'GET', url: '/metrics' })).body;
  const a = await scrape(first);
  const b = await scrape(second);
  assert.match(a, /route="\/health"/);
  assert.doesNotMatch(a, /route="\/jobs"/);
  assert.match(b, /route="\/jobs"/);
  assert.doesNotMatch(b, /route="\/health"/);
});

test('oversized jobs return 413 without entering the queue', async (t) => {
  const store = new MemoryStore();
  const app = buildApp(store);
  t.after(() => app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/jobs',
    payload: { data: 'x'.repeat(1024 * 1024) },
  });
  assert.equal(res.statusCode, 413);
  assert.deepEqual(await store.list(), []);
});

test('job listings disable caching and reflect worker progress', async (t) => {
  const store = new MemoryStore();
  const app = buildApp(store);
  t.after(() => app.close());
  await store.create({ task: 'resize' });

  const readStatus = async () => {
    const res = await app.inject({ method: 'GET', url: '/jobs' });
    assert.equal(res.headers['cache-control'], 'no-store');
    return res.json()[0].status;
  };
  assert.equal(await readStatus(), 'queued');
  await store.claimNext();
  assert.equal(await readStatus(), 'running');
});

test('job lookup works beyond the newest 100 and validates IDs', async (t) => {
  const store = new MemoryStore();
  const app = buildApp(store);
  t.after(() => app.close());
  const created = await app.inject({ method: 'POST', url: '/jobs', payload: { task: 'resize' } });
  const url = created.headers.location;
  assert.equal(url, '/jobs/1');
  for (let i = 0; i < 100; i++) await store.create({ i });
  await store.claimNext();
  const res = await app.inject({ method: 'GET', url });
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.json(), { ...created.json(), status: 'running' });
  assert.equal((await app.inject('/jobs/102')).statusCode, 404);
  for (const id of ['0', '1.5', 'abc', '2147483648']) {
    assert.equal((await app.inject(`/jobs/${id}`)).statusCode, 400);
  }
});

test('concurrent MemoryStore claims assign each job to only one worker', async () => {
  const store = new MemoryStore();
  const jobs = await Promise.all([1, 2, 3].map((i) => store.create({ i })));
  const claims = await Promise.all(Array.from({ length: 5 }, () => store.claimNext()));
  const ids = claims.flatMap((job) => job ? [job.id] : []);
  assert.deepEqual(ids.sort((a, b) => a - b), jobs.map((job) => job.id));
  assert.equal(claims.filter((job) => job === null).length, 2);
});

test('metrics distinguish readiness failures from successful recovery', async (t) => {
  const store = new MemoryStore();
  const app = buildApp(store);
  t.after(() => app.close());
  store.ping = async () => { throw new Error('offline'); };
  await app.inject('/ready');
  store.ping = async () => {};
  await app.inject('/ready');

  const { body } = await app.inject('/metrics');
  const counts = body.split('\n').filter((line) =>
    line.startsWith('http_request_duration_seconds_count{') && line.includes('route="/ready"')
  );
  assert.equal(counts.length, 2);
  assert.ok(counts.some((line) => line.endsWith('status_code="503"} 1')));
  assert.ok(counts.some((line) => line.endsWith('status_code="200"} 1')));
});

test('completion cannot skip queued work or reopen finished jobs', async () => {
  const store = new MemoryStore();
  const { id } = await store.create({ task: 'resize' });
  await store.complete(id);
  assert.equal((await store.get(id))?.status, 'queued');
  assert.equal((await store.claimNext())?.id, id);
  await store.complete(id);
  await store.complete(id);
  assert.equal((await store.get(id))?.status, 'done');
  assert.equal(await store.claimNext(), null);
});

test('responses expose distinct server-generated request IDs even on errors', async (t) => {
  const app = buildApp(new MemoryStore());
  t.after(() => app.close());
  const headers = { 'x-request-id': 'client-supplied' };
  const ok = await app.inject({ url: '/health', headers });
  const missing = await app.inject({ url: '/jobs/1', headers });
  assert.equal(missing.statusCode, 404);
  for (const res of [ok, missing]) {
    assert.match(String(res.headers['x-request-id']), /^[a-f0-9-]{36}$/);
  }
  assert.notEqual(ok.headers['x-request-id'], missing.headers['x-request-id']);
});

test('job list limits select the newest jobs and reject ambiguous values', async (t) => {
  const store = new MemoryStore();
  const app = buildApp(store);
  t.after(() => app.close());
  await store.create('older');
  const newest = await store.create('newer');
  assert.deepEqual((await app.inject('/jobs?limit=1')).json(), [newest]);
  assert.equal((await app.inject('/jobs?limit=100')).statusCode, 200);
  for (const limit of ['', '0', '-1', '1.5', '101', '1&limit=2']) {
    assert.equal((await app.inject(`/jobs?limit=${limit}`)).statusCode, 400);
  }
});

test('before excludes the cursor and keeps pages stable across inserts', async (t) => {
  const store = new MemoryStore();
  const app = buildApp(store);
  t.after(() => app.close());
  for (let i = 0; i < 4; i++) await store.create({ i });
  const page = await app.inject('/jobs?limit=2');
  const cursor = page.json()[1].id;
  await store.create('new');
  const next = await app.inject(`/jobs?limit=2&before=${cursor}`);
  assert.deepEqual(next.json().map((job: { id: number }) => job.id), [2, 1]);
  assert.deepEqual((await app.inject('/jobs?before=1')).json(), []);
  for (const value of ['0', 'abc', '2147483648', '1&before=2']) {
    assert.equal((await app.inject(`/jobs?before=${value}`)).statusCode, 400);
  }
});
