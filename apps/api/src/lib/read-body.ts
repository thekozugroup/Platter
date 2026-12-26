/**
 * Enforce the limit on decoded bytes. Content-Length may be absent, incorrect or
 * refer to a compressed representation. Keep just one growing buffer, even when
 * a slow upstream sends a very long sequence of tiny chunks.
 */
export async function readBoundedBody(
  response: Response,
  limit: number,
  tooLarge: () => Error,
): Promise<Buffer> {
  const body = response.body;
  if (!body) return Buffer.alloc(0);
  if (Number(response.headers.get('content-length')) > limit) {
    await body.cancel().catch(() => undefined);
    throw tooLarge();
  }

  const reader = body.getReader();
  let bytes = Buffer.alloc(0);
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return bytes.subarray(0, length);
      const end = length + chunk.value.byteLength;
      if (end > limit) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      if (end > bytes.length) {
        const next = Buffer.alloc(Math.min(limit, Math.max(end, bytes.length * 2, 4096)));
        bytes.copy(next, 0, 0, length);
        bytes = next;
      }
      bytes.set(chunk.value, length);
      length = end;
    }
  } finally {
    reader.releaseLock();
  }
}
