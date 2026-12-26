import Fastify from 'fastify';
import { PlatterError } from '@platter/shared';
import { expect, it } from 'vitest';
import errorHandler from '../error-handler.js';

it('preserves explicit retry advice and command uncertainty across the HTTP error handler', async () => {
  const app = Fastify({ logger: false });
  await app.register(errorHandler);
  app.post('/uncertain', async () => {
    throw new PlatterError('service_unavailable', 'The command may have run.', {
      retryable: false,
      details: { rcon: ['timeout'] },
      cause: new Error('private'),
    });
  });
  app.post('/busy', async () => {
    throw new PlatterError('invalid_state', 'Server busy.', { retryable: true });
  });
  try {
    const response = await app.inject({ method: 'POST', url: '/uncertain' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: 'service_unavailable',
        message: 'The command may have run.',
        retryable: false,
        details: { rcon: ['timeout'] },
        requestId: response.headers['x-request-id'],
      },
    });
    const busy = await app.inject({ method: 'POST', url: '/busy' });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error.retryable).toBe(true);
  } finally {
    await app.close();
  }
});
