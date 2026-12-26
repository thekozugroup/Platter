/**
 * Deliver a committed change to the affected sockets on this panel. Connections
 * subscribe before reading their grants, so a racing change closes the handshake
 * too. Other processes and out-of-band edits are covered by fresh database reads.
 */
type Subscription = { serverId: string; familyId: string; invalidate: () => void };

export class ConsoleGrants {
  readonly #watchers = new Map<string, Set<Subscription>>();

  watch(userId: string, serverId: string, familyId: string, invalidate: () => void): () => void {
    const entry = { serverId, familyId, invalidate };
    const set = this.#watchers.get(userId) ?? new Set<Subscription>();
    set.add(entry);
    this.#watchers.set(userId, set);
    return () => {
      if (set.delete(entry) && set.size === 0) this.#watchers.delete(userId);
    };
  }

  changed(userId: string, serverId?: string, familyId?: string): void {
    const watched = this.#watchers.get(userId);
    if (!watched) return;
    for (const entry of [...watched]) {
      if (
        (serverId === undefined || entry.serverId === serverId) &&
        (familyId === undefined || entry.familyId === familyId)
      )
        entry.invalidate();
    }
  }
}
