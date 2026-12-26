import type { FastifyReply } from 'fastify';

/** Stop read-only work on disconnect. A response that was sent normally also emits close. */
export function clientAbortSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  const response = reply.raw;
  if (response.destroyed && !response.writableEnded) controller.abort();
  else
    response.once('close', () => {
      if (!response.writableEnded) controller.abort();
    });
  return controller.signal;
}
