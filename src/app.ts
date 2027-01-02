import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { registerMetrics } from './metrics.js';
import type { JobStore } from './store.js';

function validJobId(id: unknown): id is string {
  return typeof id === 'string' && /^[1-9][0-9]*$/.test(id) && Number(id) <= 2147483647;
}

export function buildApp(store: JobStore) {
  const app = Fastify({ genReqId: () => randomUUID(), logger: process.env.NODE_ENV !== 'test' });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  registerMetrics(app);

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof Error && 'statusCode' in error &&
        typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      throw error;
    }
    req.log.error({ err: error }, 'request failed');
    return reply.code(500).send({ error: 'Internal server error' });
  });

  // Liveness: the process is up. Kubernetes restarts the pod if this fails.
  app.get('/health', async () => ({ status: 'ok' }));

  // Readiness: the process can serve traffic, which means the database answers.
  app.get('/ready', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    try {
      await store.ping();
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'database unavailable' });
    }
  });

  app.post('/jobs', async (req, reply) => {
    if (req.body === undefined || req.body === null) {
      return reply.code(400).send({ error: 'JSON body required' });
    }
    const job = await store.create(req.body);
    return reply.header('location', `/jobs/${job.id}`).code(201).send(job);
  });

  app.get<{ Querystring: { limit?: unknown; before?: unknown } }>('/jobs', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const { limit = '100', before } = req.query;
    if (typeof limit !== 'string' || !/^(?:[1-9][0-9]?|100)$/.test(limit)) {
      return reply.code(400).send({ error: 'limit must be an integer from 1 to 100' });
    }
    if (before !== undefined && !validJobId(before)) {
      return reply.code(400).send({ error: 'Invalid before cursor' });
    }
    return store.list(Number(limit), before === undefined ? undefined : Number(before));
  });

  app.get<{ Params: { id: string } }>('/jobs/:id', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const { id } = req.params;
    // PostgreSQL SERIAL IDs are positive signed 32-bit integers.
    if (!validJobId(id)) {
      return reply.code(400).send({ error: 'Invalid job ID' });
    }
    const job = await store.get(Number(id));
    if (!job) return reply.code(404).send({ error: 'Job not found' });
    return job;
  });

  return app;
}
