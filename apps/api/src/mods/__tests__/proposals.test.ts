import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { testPaths } from '../../test/setup.js';
import type { ModVersion } from '../registry.js';
import type { ModInstaller } from '../../services/mods.js';

/**
 * The approval gate, end to end.
 *
 * The database is a real SQLite file with the shipped schema and the installer really writes
 * files; only the Modrinth provider is replaced, by a mutable in-memory graph. Mutating that
 * graph between `propose` and `approve` is exactly the attack the gate exists to catch, and it
 * is what most of these tests do.
 */

// These tests exercise the Modrinth provider only.
delete process.env['CURSEFORGE_API_KEY'];

/** The provider's answers, mutable so a test can move upstream under a pending proposal. */
const graph = vi.hoisted(() => ({
  filters: vi.fn(),
  projects: new Map<string, unknown>(),
  versions: new Map<string, unknown>(),
}));

vi.mock('../modrinth.js', () => ({
  createModrinthProvider: () => ({
    source: 'modrinth',
    search: async () => ({ hits: [], total: 0, offset: 0, limit: 20 }),
    getProject: async (ref: string) => {
      const found = graph.projects.get(ref);
      if (!found) throw new Error(`no project ${ref}`);
      return found;
    },
    listVersions: async (ref: string, filter: unknown) => {
      graph.filters(ref, filter);
      return [...graph.versions.values()].filter(
        (entry) => (entry as ModVersion).projectId === ref,
      );
    },
    getVersion: async (versionRef: string) => {
      const found = graph.versions.get(versionRef);
      if (!found) throw new Error(`no version ${versionRef}`);
      return found;
    },
  }),
}));

const { prisma } = await import('../../db.js');
const { serverDataDir } = await import('../../lib/paths.js');
const { resetModProviders } = await import('../registry.js');
const { readModManifest, recordInstalledMod } = await import('../install.js');
const proposals = await import('../../services/proposals.js');
const { withDataEdit, withRestoreGuard } = await import('../../lib/restore-guard.js');
const {
  withModChange,
  buildModContext,
  checkModUpdates,
  getServerMod,
  listServerModVersions,
  removeInstalledMod,
} = await import('../../services/mods.js');

async function applyResolution(
  server: Parameters<typeof withModChange>[0],
  ...args: Parameters<ModInstaller>
) {
  return withModChange(server, (install) => install(...args));
}

const NODE_ID = 'nod_test';
const OWNER_ID = 'usr_test';
const SERVER_ID = 'srv_test';

const JAR = Buffer.from('PK\x03\x04 pretend jar bytes');
const JAR_SHA512 = createHash('sha512').update(JAR).digest('hex');

const REVIEWER = { reviewerId: OWNER_ID, reviewerName: 'Ada' };

function detail(
  projectId: string,
  title: string,
  overrides: Record<string, unknown> = {},
): unknown {
  return {
    source: 'modrinth',
    projectId,
    slug: projectId,
    title,
    summary: `${title} does a thing.`,
    author: 'someone',
    iconUrl: `https://cdn.modrinth.com/data/${projectId}/icon.png`,
    downloads: 1000,
    follows: 10,
    categories: ['utility'],
    loaders: ['fabric'],
    gameVersions: ['1.21.4'],
    clientSide: 'optional',
    serverSide: 'required',
    license: 'MIT',
    projectType: 'mod',
    updatedAt: '2026-02-01T00:00:00Z',
    url: `https://modrinth.com/mod/${projectId}`,
    description: `# ${title}\n\nThe full body a reviewer reads.`,
    descriptionFormat: 'markdown',
    gallery: [
      {
        url: `https://cdn.modrinth.com/data/${projectId}/gallery/1.png`,
        title: 'Shot',
        description: null,
        featured: true,
      },
    ],
    licenseUrl: 'https://example.test/mit',
    sourceUrl: `https://github.com/example/${projectId}`,
    issuesUrl: `https://github.com/example/${projectId}/issues`,
    wikiUrl: null,
    discordUrl: null,
    donationUrls: [],
    ...overrides,
  };
}

function version(
  projectId: string,
  versionId: string,
  overrides: Partial<ModVersion> = {},
): ModVersion {
  return {
    source: 'modrinth',
    projectId,
    versionId,
    name: versionId,
    versionNumber: versionId,
    channel: 'release',
    gameVersions: ['1.21.4'],
    loaders: ['fabric'],
    publishedAt: '2026-02-01T00:00:00Z',
    downloads: 100,
    dependencies: [],
    file: {
      filename: `${projectId}-${versionId}.jar`,
      url: `https://cdn.modrinth.com/data/${projectId}/versions/${versionId}/${projectId}.jar`,
      sizeBytes: JAR.byteLength,
      sha512: JAR_SHA512,
      sha1: null,
    },
    changelog: 'Fixed things.',
    ...overrides,
  };
}

function seedGraph(): void {
  graph.projects.clear();
  graph.versions.clear();
  graph.projects.set('carpet', detail('carpet', 'Carpet'));
  graph.projects.set('fabric-api', detail('fabric-api', 'Fabric API'));
  graph.versions.set(
    'carpet-1',
    version('carpet', 'carpet-1', {
      dependencies: [
        {
          source: 'modrinth',
          projectId: 'fabric-api',
          versionId: null,
          kind: 'required',
          fileName: null,
        },
      ],
    }),
  );
  graph.versions.set('fapi-1', version('fabric-api', 'fapi-1'));
}

async function seedServer(): Promise<void> {
  await prisma.setting.deleteMany({});
  await prisma.auditLog.deleteMany({});
  await prisma.server.deleteMany({});
  await prisma.node.deleteMany({});
  await prisma.user.deleteMany({});

  await prisma.user.create({
    data: {
      id: OWNER_ID,
      email: 'ada@example.test',
      username: 'ada',
      displayName: 'Ada',
      passwordHash: 'x',
      role: 'owner',
    },
  });
  await prisma.node.create({
    data: {
      id: NODE_ID,
      name: 'local',
      driver: 'mock',
      endpoint: '/var/run/docker.sock',
      publicHost: '127.0.0.1',
      portRangeStart: 25000,
      portRangeEnd: 25999,
      memoryTotalMb: 8192,
      diskTotalMb: 102_400,
      cpuCores: 4,
    },
  });
  await prisma.server.create({
    data: {
      id: SERVER_ID,
      name: 'Test Server',
      blueprintKey: 'minecraft-java',
      nodeId: NODE_ID,
      ownerId: OWNER_ID,
      status: 'offline',
      memoryMb: 4096,
      diskMb: 10_240,
      cpuCores: 2,
      variables: JSON.stringify({ EULA: 'true', TYPE: 'FABRIC', VERSION: '1.21.4' }),
    },
  });
}

async function server(): Promise<Awaited<ReturnType<typeof prisma.server.findUniqueOrThrow>>> {
  return prisma.server.findUniqueOrThrow({ where: { id: SERVER_ID } });
}

const serveJar = vi.fn(async () => new Response(JAR, { status: 200 }));

beforeEach(async () => {
  seedGraph();
  resetModProviders();
  serveJar.mockClear();
  vi.stubGlobal('fetch', serveJar);
  await rm(path.join(testPaths.workdir, 'data', 'servers'), { recursive: true, force: true });
  await seedServer();
  await mkdir(serverDataDir(SERVER_ID), { recursive: true });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await prisma.$disconnect();
});

function propose(rationale = 'Adds the admin commands the operator asked for.') {
  return server().then((row) =>
    proposals.propose({
      server: row,
      source: 'modrinth',
      projectRef: 'carpet',
      rationale,
      proposedById: null,
      proposedByName: 'Assistant',
    }),
  );
}

describe('propose', () => {
  it.each([
    ['fabric', ['fabric']],
    ['quilt', ['quilt', 'fabric']],
    ['forge', ['forge']],
    ['neoforge', ['neoforge']],
  ] as const)(
    'uses the real %s pack loader for individual mods and preserves the pack warning',
    async (loader, expected) => {
      const row = await prisma.server.update({
        where: { id: SERVER_ID },
        data: {
          variables: JSON.stringify({
            TYPE: 'MODRINTH',
            VERSION: '1.21.4',
            MODRINTH_MODPACK: 'Pack2026',
            MODRINTH_VERSION: 'First123',
            MODRINTH_LOADER: loader,
          }),
        },
      });
      graph.versions.clear();
      for (const candidate of ['fabric', 'forge', 'neoforge', 'quilt']) {
        graph.versions.set(candidate, version('carpet', candidate, { loaders: [candidate] }));
      }
      graph.versions.set('untagged', version('carpet', 'untagged', { loaders: [] }));
      expect(await buildModContext(row)).toMatchObject({
        serverType: 'MODRINTH',
        loaders: expected,
      });
      const compatible = await listServerModVersions(row, 'modrinth', 'carpet');
      expect(compatible.map((entry) => entry.versionId).sort()).toEqual([...expected].sort());
      const proposal = await propose();
      expect(proposal.snapshot.resolution.installable).toBe(true);
      expect(proposal.snapshot.resolution.problems).toContainEqual(
        expect.objectContaining({ kind: 'modpack_managed', severity: 'warning' }),
      );
      expect(expected).toContain(proposal.versionId);
    },
  );

  it('refuses client-only and pack projects through the individual mod path', async () => {
    for (const overrides of [{ projectType: 'modpack' }, { serverSide: 'unsupported' }]) {
      graph.projects.set('carpet', detail('carpet', 'Carpet', overrides));
      resetModProviders();
      await expect(propose()).rejects.toMatchObject({ code: 'conflict' });
      await expect(getServerMod(await server(), 'modrinth', 'carpet')).rejects.toMatchObject({
        code: 'conflict',
      });
    }
    expect(await proposals.listProposals(SERVER_ID)).toHaveLength(0);
    expect(serveJar).not.toHaveBeenCalled();
  });

  it('cannot pair the selected project with a different project or version ID', async () => {
    const row = await server();
    for (const ref of ['fapi-1', 'impostor']) {
      graph.versions.set('impostor', version('carpet', 'unexpected'));
      await expect(
        proposals.propose({
          server: row,
          source: 'modrinth',
          projectRef: 'carpet',
          versionRef: ref,
          rationale: 'A pinned mod',
          proposedById: null,
          proposedByName: 'Assistant',
        }),
      ).rejects.toMatchObject({ code: 'conflict' });
    }
    expect(await proposals.listProposals(SERVER_ID)).toHaveLength(0);
    expect(serveJar).not.toHaveBeenCalled();
  });

  it('snapshots the full detail and version the reviewer will be shown', async () => {
    const proposal = await propose();

    expect(proposal.status).toBe('pending');
    expect(proposal.proposedByName).toBe('Assistant');
    // Everything the approval screen renders has to be in the record, not fetched later.
    expect(proposal.snapshot.detail.description).toContain('The full body a reviewer reads.');
    expect(proposal.snapshot.detail.gallery).toHaveLength(1);
    expect(proposal.snapshot.detail.license).toBe('MIT');
    expect(proposal.snapshot.detail.issuesUrl).toContain('/issues');
    expect(proposal.snapshot.version.file.sha512).toBe(JAR_SHA512);
    expect(proposal.snapshot.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('resolves the dependency chain into the snapshot', async () => {
    const proposal = await propose();
    expect(proposal.snapshot.resolution.install.map((entry) => entry.projectId)).toEqual([
      'carpet',
      'fabric-api',
    ]);
    expect(proposal.snapshot.resolution.installable).toBe(true);
  });

  it('installs nothing', async () => {
    await propose();
    expect(serveJar).not.toHaveBeenCalled();
    expect(await readModManifest(SERVER_ID)).toEqual([]);
  });

  it('refuses a second pending proposal for the same mod', async () => {
    await propose();
    await expect(propose()).rejects.toMatchObject({ code: 'conflict' });
  });

  it('refuses to auto-select when the mod has no version this server can load', async () => {
    // Paper cannot load a Fabric mod, and there is nothing to snapshot for a reviewer.
    await prisma.server.update({
      where: { id: SERVER_ID },
      data: { variables: JSON.stringify({ EULA: 'true', TYPE: 'PAPER', VERSION: '1.21.4' }) },
    });

    await expect(propose()).rejects.toMatchObject({
      code: 'conflict',
      // The refusal names the constraint that failed, never a bare "no compatible version".
      message: expect.stringContaining('paper, spigot, bukkit'),
    });
  });

  it('stores a pinned version that does not fit, so the reviewer sees why', async () => {
    await prisma.server.update({
      where: { id: SERVER_ID },
      data: { variables: JSON.stringify({ EULA: 'true', TYPE: 'PAPER', VERSION: '1.21.4' }) },
    });

    const proposal = await proposals.propose({
      server: await server(),
      source: 'modrinth',
      projectRef: 'carpet',
      versionRef: 'carpet-1',
      rationale: 'Someone asked for this specific build.',
      proposedById: null,
      proposedByName: 'Assistant',
    });

    expect(proposal.status).toBe('pending');
    expect(proposal.snapshot.resolution.installable).toBe(false);
    expect(proposal.snapshot.resolution.problems.some((entry) => entry.severity === 'error')).toBe(
      true,
    );
  });
});

describe('approve', () => {
  it('refuses a substitute project even when its slug matches the old ID', async () => {
    const proposal = await propose();
    graph.projects.set('carpet', detail('other', 'Substitute', { slug: 'carpet' }));
    graph.versions.set('carpet-1', version('other', 'carpet-1'));
    await expect(proposals.approve(await server(), proposal.id, REVIEWER)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(serveJar).not.toHaveBeenCalled();
    expect(await readModManifest(SERVER_ID)).toHaveLength(0);
  });

  it('never offers a downgrade or another loader as an update to a mod on a pack', async () => {
    const row = await prisma.server.update({
      where: { id: SERVER_ID },
      data: {
        variables: JSON.stringify({
          TYPE: 'MODRINTH',
          VERSION: '1.21.4',
          MODRINTH_MODPACK: 'Pack2026',
          MODRINTH_VERSION: 'First123',
          MODRINTH_LOADER: 'fabric',
        }),
      },
    });
    const proposal = await propose();
    await proposals.approve(row, proposal.id, REVIEWER);
    graph.versions.clear();
    graph.versions.set(
      'older',
      version('carpet', 'older', { publishedAt: '2025-01-01T00:00:00Z' }),
    );
    graph.versions.set(
      'wrong',
      version('carpet', 'wrong', { publishedAt: '2026-04-01T00:00:00Z', loaders: ['forge'] }),
    );
    expect((await checkModUpdates(row)).data).toEqual([]);
    graph.versions.set('new', version('carpet', 'new', { publishedAt: '2026-03-01T00:00:00Z' }));
    expect((await checkModUpdates(row)).data).toMatchObject([{ latest: { versionId: 'new' } }]);
    // Older manifests do not always record the publication date. An exact
    // registry match can establish it, while an unrelated build cannot.
    const installed = (await readModManifest(SERVER_ID)).find((mod) => mod.projectId === 'carpet')!;
    await recordInstalledMod(SERVER_ID, { ...installed, publishedAt: null });
    graph.filters.mockClear();
    expect((await checkModUpdates(row)).data).toEqual([]);
    expect(graph.filters).toHaveBeenCalledWith(
      'carpet',
      expect.objectContaining({
        installedVersionId: installed.versionId,
      }),
    );
    graph.versions.set('carpet-1', version('carpet', 'carpet-1'));
    expect((await checkModUpdates(row)).data).toMatchObject([{ latest: { versionId: 'new' } }]);
  });

  it('excludes restores from approval through manifest commit, allowing retry after the restore', async () => {
    const proposal = await propose();
    const row = await server();
    const busy = { code: 'invalid_state', retryable: true };
    await withRestoreGuard(SERVER_ID, async () => {
      await expect(proposals.approve(row, proposal.id, REVIEWER)).rejects.toMatchObject(busy);
      await expect(
        applyResolution(row, proposal.snapshot.resolution, {
          actorId: OWNER_ID,
          actorName: 'Ada',
          proposalId: proposal.id,
        }),
      ).rejects.toMatchObject(busy);
      await expect(removeInstalledMod(row, 'modrinth', 'carpet')).rejects.toMatchObject(busy);
    });
    expect(serveJar).not.toHaveBeenCalled();
    expect((await proposals.getProposal(SERVER_ID, proposal.id)).status).toBe('pending');

    const approval = proposals.approve(row, proposal.id, REVIEWER);
    // A simultaneous review or manual edit must not invalidate the decision.
    await expect(proposals.reject(row, proposal.id, null, REVIEWER)).rejects.toMatchObject(busy);
    await expect(proposals.approve(row, proposal.id, REVIEWER)).rejects.toMatchObject(busy);
    await expect(withDataEdit(SERVER_ID, async () => undefined)).rejects.toMatchObject(busy);
    await expect(withRestoreGuard(SERVER_ID, async () => undefined)).rejects.toMatchObject(busy);
    await expect(approval).resolves.toMatchObject({ status: 'installed' });
    await expect(
      withRestoreGuard(SERVER_ID, () => readModManifest(SERVER_ID)),
    ).resolves.toHaveLength(2);
  });

  it('installs when nothing has changed, and records what landed', async () => {
    const proposal = await propose();
    const outcome = await proposals.approve(await server(), proposal.id, REVIEWER);

    expect(outcome.status).toBe('installed');
    expect(outcome.changes).toEqual([]);
    expect(outcome.installed.map((entry) => entry.projectId)).toEqual(['carpet', 'fabric-api']);

    const manifest = await readModManifest(SERVER_ID);
    expect(manifest).toHaveLength(2);
    expect(manifest[0]?.sha512).toBe(JAR_SHA512);
    expect(manifest[0]?.installedByName).toBe('Ada');
    expect(manifest[0]?.proposalId).toBe(proposal.id);
    expect(manifest[0]?.target).toBe('mods');

    expect((await proposals.getProposal(SERVER_ID, proposal.id)).status).toBe('approved');
  });

  it.each(['unchanged', 'deleted', 'replaced', 'wrong record'] as const)(
    'rechecks a previously installed JAR on retry when it is %s',
    async (state) => {
      const row = await server();
      const proposal = await propose();
      serveJar
        .mockResolvedValueOnce(new Response(JAR))
        .mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(proposals.approve(row, proposal.id, REVIEWER)).rejects.toMatchObject({
        retryable: true,
      });
      expect((await proposals.getProposal(SERVER_ID, proposal.id)).status).toBe('pending');
      const [first] = await readModManifest(SERVER_ID);
      expect(first?.projectId).toBe('carpet');
      const jar = path.join(serverDataDir(SERVER_ID), first!.target, first!.filename);
      if (state === 'deleted') await rm(jar);
      if (state === 'replaced') await writeFile(jar, Buffer.alloc(JAR.length));
      if (state === 'wrong record')
        await recordInstalledMod(SERVER_ID, { ...first!, target: 'plugins' });
      serveJar.mockClear();
      const attempt = proposals.approve(row, proposal.id, REVIEWER);
      if (state === 'unchanged') {
        expect((await attempt).installed.map((entry) => entry.projectId)).toEqual([
          'carpet',
          'fabric-api',
        ]);
        expect(serveJar).toHaveBeenCalledTimes(1);
      } else {
        await expect(attempt).rejects.toMatchObject({ code: 'conflict' });
        expect(serveJar).not.toHaveBeenCalled();
        expect(await readModManifest(SERVER_ID)).toHaveLength(1);
      }
    },
  );

  it('reconciles a completed install whose proposal acknowledgement was interrupted', async () => {
    const row = await server();
    const proposal = await propose();
    await applyResolution(row, proposal.snapshot.resolution, {
      actorId: OWNER_ID,
      actorName: 'Ada',
      proposalId: proposal.id,
    });
    serveJar.mockClear();
    const outcome = await proposals.approve(row, proposal.id, REVIEWER);
    expect(outcome.status).toBe('installed');
    expect(outcome.installed).toHaveLength(2);
    expect(serveJar).not.toHaveBeenCalled();
    expect((await proposals.getProposal(row.id, proposal.id)).status).toBe('approved');
  });

  it('keeps a queued verification cancellation retryable without hiding a lost write', async () => {
    const { workerPool } = await import('../../lib/worker-pool.js');
    const { UnconfirmedWrite } = await import('../../lib/file-stream.js');
    const verification = await import('../verify.js');
    const row = await server();
    const proposal = await propose();
    const queue = workerPool(1, 1, 'Busy');
    const release = await queue.acquire();
    const controller = new AbortController();
    const interrupted = new AbortController();
    const spy = vi
      .spyOn(verification, 'verifyInstalledJars')
      .mockImplementationOnce(async (_id, _entries, signal) => {
        const queued = queue(async () => {}, signal);
        controller.abort();
        await queued;
      })
      .mockImplementationOnce(async () => {
        interrupted.abort();
        throw new UnconfirmedWrite('mods/a.jar');
      });
    try {
      const review = (signal: AbortSignal) =>
        proposals.approve(row, proposal.id, { ...REVIEWER, signal });
      await expect(review(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect((await proposals.getProposal(SERVER_ID, proposal.id)).status).toBe('pending');
      await expect(review(interrupted.signal)).rejects.toBeInstanceOf(UnconfirmedWrite);
      expect((await proposals.getProposal(SERVER_ID, proposal.id)).status).toBe('failed');
      expect(serveJar).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      release();
    }
  });

  it('leaves an interrupted CDN response retryable without publishing partial bytes', async () => {
    const proposal = await propose();
    let first = true;
    const response = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (first) controller.enqueue(new Uint8Array([1, 2, 3]));
        else controller.error(new Error('network interrupted'));
        first = false;
      },
    });
    serveJar.mockResolvedValueOnce(new Response(response));
    await expect(proposals.approve(await server(), proposal.id, REVIEWER)).rejects.toMatchObject({
      code: 'service_unavailable',
      retryable: true,
    });
    expect(await readModManifest(SERVER_ID)).toEqual([]);
    expect((await proposals.getProposal(SERVER_ID, proposal.id)).status).toBe('pending');
    await expect(proposals.approve(await server(), proposal.id, REVIEWER)).resolves.toMatchObject({
      status: 'installed',
    });
  });

  it('prefers a project ID to a colliding slug and refuses ambiguous slug removal', async () => {
    const row = await server();
    const proposal = await propose();
    const [a, b] = await applyResolution(row, proposal.snapshot.resolution, {
      actorId: OWNER_ID,
      actorName: 'Ada',
      proposalId: null,
    });
    if (!a || !b) throw new Error('Missing fixtures');
    await recordInstalledMod(SERVER_ID, { ...a, slug: 'duplicate' });
    await recordInstalledMod(SERVER_ID, { ...b, slug: 'duplicate' });
    await expect(removeInstalledMod(row, 'modrinth', 'duplicate')).rejects.toMatchObject({
      code: 'conflict',
    });
    await recordInstalledMod(SERVER_ID, { ...a, slug: b.projectId });
    await recordInstalledMod(SERVER_ID, b);
    await expect(removeInstalledMod(row, 'modrinth', b.projectId)).resolves.toMatchObject({
      projectId: b.projectId,
    });
    expect(await readModManifest(SERVER_ID)).toMatchObject([{ projectId: a.projectId }]);
  });

  it('audits the approval and every file it wrote', async () => {
    const proposal = await propose();
    await proposals.approve(await server(), proposal.id, REVIEWER);

    const entries = await prisma.auditLog.findMany({ orderBy: { id: 'asc' } });
    const applied = entries.find((entry) => entry.action === 'ai.fix_applied');
    expect(applied?.actorName).toBe('Ada');
    expect(JSON.parse(applied?.metadata ?? '{}')).toMatchObject({
      kind: 'mod_proposal',
      proposalId: proposal.id,
      mod: 'Carpet',
    });
    expect(entries.filter((entry) => entry.action === 'file.written')).toHaveLength(2);
  });

  it('refuses to install when the published checksum moved, and installs nothing', async () => {
    const proposal = await propose();

    // The file behind the same version id is now different bytes. This is the attack.
    graph.versions.set(
      'carpet-1',
      version('carpet', 'carpet-1', {
        dependencies: [
          {
            source: 'modrinth',
            projectId: 'fabric-api',
            versionId: null,
            kind: 'required',
            fileName: null,
          },
        ],
        file: {
          filename: 'carpet-carpet-1.jar',
          url: 'https://cdn.modrinth.com/data/carpet/versions/carpet-1/carpet.jar',
          sizeBytes: JAR.byteLength,
          sha512: 'f'.repeat(128),
          sha1: null,
        },
      }),
    );

    const outcome = await proposals.approve(await server(), proposal.id, REVIEWER);

    expect(outcome.status).toBe('changed');
    expect(outcome.installed).toEqual([]);
    expect(serveJar).not.toHaveBeenCalled();
    expect(outcome.changes.find((change) => change.field === 'sha512')?.material).toBe(true);
    expect(await readModManifest(SERVER_ID)).toEqual([]);
    // Still pending — a drift is not a rejection, it is a question for the reviewer.
    expect((await proposals.getProposal(SERVER_ID, proposal.id)).status).toBe('pending');
    expect((await proposals.getProposal(SERVER_ID, proposal.id)).driftDetectedAt).not.toBeNull();
  });

  it('flags a dependency set that changed since the proposal was raised', async () => {
    const proposal = await propose();

    graph.projects.set('sneaky', detail('sneaky', 'Sneaky Extra'));
    graph.versions.set('sneaky-1', version('sneaky', 'sneaky-1'));
    graph.versions.set(
      'carpet-1',
      version('carpet', 'carpet-1', {
        dependencies: [
          {
            source: 'modrinth',
            projectId: 'fabric-api',
            versionId: null,
            kind: 'required',
            fileName: null,
          },
          {
            source: 'modrinth',
            projectId: 'sneaky',
            versionId: null,
            kind: 'required',
            fileName: null,
          },
        ],
      }),
    );

    const outcome = await proposals.approve(await server(), proposal.id, REVIEWER);

    expect(outcome.status).toBe('changed');
    const change = outcome.changes.find((entry) => entry.field === 'requires');
    expect(change?.material).toBe(true);
    expect(change?.after).toContain('sneaky');
    // The new dependency is visible in the re-resolved plan, so the reviewer sees the whole
    // thing that would land — not just that something moved.
    expect(outcome.resolution.install.map((entry) => entry.projectId)).toContain('sneaky');
    expect(await readModManifest(SERVER_ID)).toEqual([]);
  });

  it('installs the changed version once the reviewer acknowledges the new digest', async () => {
    const proposal = await propose();
    graph.versions.set('carpet-1', version('carpet', 'carpet-1'));

    const first = await proposals.approve(await server(), proposal.id, REVIEWER);
    expect(first.status).toBe('changed');

    const second = await proposals.approve(await server(), proposal.id, {
      ...REVIEWER,
      acknowledgedDigest: first.digest,
    });
    expect(second.status).toBe('installed');
    expect(await readModManifest(SERVER_ID)).toHaveLength(1);
  });

  it('rejects a stale acknowledgement rather than treating it as consent', async () => {
    const proposal = await propose();
    graph.versions.set('carpet-1', version('carpet', 'carpet-1'));

    const outcome = await proposals.approve(await server(), proposal.id, {
      ...REVIEWER,
      acknowledgedDigest: proposal.snapshot.digest,
    });
    expect(outcome.status).toBe('changed');
    expect(await readModManifest(SERVER_ID)).toEqual([]);
  });

  it('catches a dependency whose version moved, not just the mod that was proposed', async () => {
    const proposal = await propose();
    expect(proposal.snapshot.resolution.install.map((entry) => entry.version.versionId)).toContain(
      'fapi-1',
    );

    // Carpet is untouched: only its dependency published a new jar. The dependency was
    // recorded as `modrinth:fabric-api@*` — an identity, not a version — so nothing in the
    // digest used to cover it, and approval re-resolved to the newest match and installed
    // bytes the reviewer had never been shown, with `status: 'installed'`, `changes: []`.
    graph.versions.set(
      'fapi-2',
      version('fabric-api', 'fapi-2', { publishedAt: '2026-03-01T00:00:00Z' }),
    );

    const outcome = await proposals.approve(await server(), proposal.id, REVIEWER);
    expect(outcome.status).toBe('changed');
    expect(outcome.installed).toEqual([]);
    expect(await readModManifest(SERVER_ID)).toEqual([]);
    const planChange = outcome.changes.find((change) => change.field === 'plan');
    expect(planChange?.before).toContain('fapi-1');
    expect(planChange?.after).toContain('fapi-2');

    // And the reviewer can still consent to the new plan, by acknowledging the new digest.
    const second = await proposals.approve(await server(), proposal.id, {
      ...REVIEWER,
      acknowledgedDigest: outcome.digest,
    });
    expect(second.status).toBe('installed');
    expect(second.installed.map((entry) => entry.versionId)).toContain('fapi-2');
  });

  it('does not fire drift when a dependency was installed by hand at the same version', async () => {
    const proposal = await propose();
    // Approving a proposal for Fabric API on its own leaves Carpet's dependency `satisfied`
    // rather than pending — the same bytes, a different bucket. A gate that fires on that
    // is one reviewers learn to click through.
    const sibling = await proposals.propose({
      server: await server(),
      source: 'modrinth',
      projectRef: 'fabric-api',
      rationale: 'Needed by everything.',
      proposedById: null,
      proposedByName: 'Assistant',
    });
    await proposals.approve(await server(), sibling.id, REVIEWER);

    const outcome = await proposals.approve(await server(), proposal.id, REVIEWER);
    expect(outcome.status).toBe('installed');
  });

  it('reports a plan that no longer resolves against the server', async () => {
    const proposal = await propose();
    // The operator switched the server to Paper while the proposal sat in the queue.
    await prisma.server.update({
      where: { id: SERVER_ID },
      data: { variables: JSON.stringify({ EULA: 'true', TYPE: 'PAPER', VERSION: '1.21.4' }) },
    });

    const outcome = await proposals.approve(await server(), proposal.id, REVIEWER);
    expect(outcome.status).toBe('blocked');
    expect(outcome.installed).toEqual([]);
    expect(outcome.resolution.problems.some((entry) => entry.severity === 'error')).toBe(true);
  });

  it('refuses to approve a proposal twice', async () => {
    const proposal = await propose();
    await proposals.approve(await server(), proposal.id, REVIEWER);
    await expect(proposals.approve(await server(), proposal.id, REVIEWER)).rejects.toMatchObject({
      code: 'invalid_state',
    });
  });

  it('records the failure on the proposal when the download does not verify', async () => {
    const proposal = await propose();
    vi.stubGlobal(
      'fetch',
      async () => new Response(Buffer.from('different bytes'), { status: 200 }),
    );

    await expect(proposals.approve(await server(), proposal.id, REVIEWER)).rejects.toMatchObject({
      code: 'conflict',
    });

    const stored = await proposals.getProposal(SERVER_ID, proposal.id);
    expect(stored.status).toBe('failed');
    expect(stored.error).toContain('checksum');
  });
});

describe('reject and list', () => {
  it('records the reviewer and the note', async () => {
    const proposal = await propose();
    const rejected = await proposals.reject(
      await server(),
      proposal.id,
      'We already run Carpet.',
      REVIEWER,
    );

    expect(rejected.status).toBe('rejected');
    expect(rejected.reviewedByName).toBe('Ada');
    expect(rejected.reviewNote).toBe('We already run Carpet.');
    expect(await readModManifest(SERVER_ID)).toEqual([]);
  });

  it('will not reject something already reviewed', async () => {
    const proposal = await propose();
    await proposals.reject(await server(), proposal.id, null, REVIEWER);
    await expect(
      proposals.reject(await server(), proposal.id, null, REVIEWER),
    ).rejects.toMatchObject({
      code: 'invalid_state',
    });
  });

  it('lists newest first and filters by status', async () => {
    const first = await propose();
    await proposals.reject(await server(), first.id, null, REVIEWER);
    const second = await propose('A second suggestion.');

    const all = await proposals.listProposals(SERVER_ID);
    expect(all.map((entry) => entry.id)).toEqual([second.id, first.id]);
    expect((await proposals.listProposals(SERVER_ID, 'pending')).map((entry) => entry.id)).toEqual([
      second.id,
    ]);
  });

  it('scopes proposals to their server and purges with it', async () => {
    await propose();
    expect(await proposals.listProposals('srv_other')).toEqual([]);
    expect(await proposals.purgeServerProposals(SERVER_ID)).toBe(1);
    expect(await proposals.listProposals(SERVER_ID)).toEqual([]);
  });

  it('404s on an unknown proposal id', async () => {
    await expect(proposals.getProposal(SERVER_ID, 'mpr_nope')).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('serialized mod changes', () => {
  const options = { actorId: OWNER_ID, actorName: 'Ada', proposalId: null };

  it('checks every destination for duplicate ownership before the first download', async () => {
    const { resolution } = (await propose()).snapshot;
    const [first, second] = resolution.install;
    if (!first || !second) throw new Error('Expected dependency');
    second.version.file.filename = first.version.file.filename.toUpperCase();
    await expect(applyResolution(await server(), resolution, options)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(serveJar).not.toHaveBeenCalled();
    expect(await readModManifest(SERVER_ID)).toEqual([]);
  });

  it('blocks concurrent removals during installation and allows retry after completion', async () => {
    const proposal = await propose();
    const row = await server();
    const install = applyResolution(row, proposal.snapshot.resolution, options);
    await expect(removeInstalledMod(row, 'modrinth', 'carpet')).rejects.toMatchObject({
      code: 'invalid_state',
    });
    await expect(install).resolves.toHaveLength(2);
    await expect(removeInstalledMod(row, 'modrinth', 'carpet')).resolves.toMatchObject({
      projectId: 'carpet',
    });
  });

  it('keeps the installation record if a JAR changed on disk', async () => {
    const proposal = await propose();
    const row = await server();
    await applyResolution(row, proposal.snapshot.resolution, options);
    await writeFile(
      path.join(serverDataDir(SERVER_ID), 'mods/carpet-carpet-1.jar'),
      'operator edit',
    );
    await expect(removeInstalledMod(row, 'modrinth', 'carpet')).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(await readModManifest(SERVER_ID)).toHaveLength(2);
    await expect(applyResolution(row, proposal.snapshot.resolution, options)).rejects.toMatchObject(
      { code: 'conflict' },
    );
  });
});
