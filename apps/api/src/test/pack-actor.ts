import { newId } from '../lib/ids.js';
import type { PackActor } from '../services/servers.js';

/** Service tests seed a user directly, without signing a browser token. */
export async function createPackActor(userId: string): Promise<PackActor> {
  const { prisma } = await import('../db.js');
  const familyId = newId('ses');
  const validUntil = Date.now() + 900_000;
  await prisma.session.create({
    data: {
      id: newId('ses'),
      userId,
      familyId,
      tokenHash: newId('ses'),
      expiresAt: new Date(validUntil),
    },
  });
  return { user: { id: userId }, familyId, validUntil };
}
