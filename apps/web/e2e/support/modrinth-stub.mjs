/**
 * A stand-in for api.modrinth.com, for the mod-proposal and modpack journeys.
 *
 * These flows both talk to a third party, and the e2e run
 * has to be able to exercise it on a machine with no egress — the same promise the unit
 * suite makes ("no Docker daemon and no network"). So the API is pointed at this process
 * with `MODRINTH_BASE_URL` and it answers the five v2 endpoints the flow actually calls:
 *
 *   GET /search                      the browser's search
 *   GET /project/:ref                the project the reviewer reads
 *   GET /project/:ref/members        the author line on the detail panel
 *   GET /project/:ref/version        version list, for "newest this server can load"
 *   GET /version/:ref                one version, when a proposal pins it
 *
 * The shapes are Modrinth's wire shapes, not Platter's: `apps/api/src/mods/modrinth.ts`
 * and the Rust worker normalize them. That normalization is part of what the
 * journey is testing. Serving Platter's own vocabulary here would skip it.
 *
 * All projects are invented. A fixture that claims to be
 * somebody's actual plugin, with their name and licence attached, is a fixture that ends up
 * quoted in a screenshot as though it were real.
 */

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import {
  project,
  version,
  members,
  searchHit,
} from '../../../../scripts/fixtures/modrinth-plugin.mjs';
import { storedZip } from '../../../../scripts/fixtures/stored-zip.mjs';

const PORT = Number(process.env.MODRINTH_STUB_PORT ?? 8793);

const pack = {
  id: 'PltrPack',
  project_type: 'modpack',
  slug: 'alpine-trails',
  title: 'Alpine Trails',
  description: 'Climb new peaks with rope bridges, climbing tools and mountain villages.',
  body: 'A fixture for the modpack flow.',
  downloads: 32480,
  icon_url: null,
  game_versions: ['26.1.1', '26.1.2'],
  loaders: ['fabric', 'forge'],
  client_side: 'required',
  server_side: 'required',
};

const archives = new Map();

// The panel compares indexes and bundled files without requesting dependencies.
function packArchive(id, loader, minecraft) {
  const original = id === 'Trail100';
  const entry = (path, size, seed, server = 'required') => ({
    path,
    fileSize: size,
    hashes: { sha512: createHash('sha512').update(seed).digest('hex') },
    env: { server },
    downloads: ['https://example.invalid/alpine'],
  });
  const files = [
    entry('mods/rope-bridges.jar', 'bridges'.length, 'bridges'),
    entry('mods/climbing-tools.jar', id.length, id),
    entry('mods/waypoints.jar', 480000, 'map', 'optional'),
    entry('mods/summit-shaders.jar', 510000, id, 'unsupported'),
    original
      ? entry('mods/old-villages.jar', 620000, 'old')
      : entry('mods/mountain-villages.jar', 920000, 'new'),
  ];
  const index = {
    formatVersion: 1,
    game: 'minecraft',
    name: pack.title,
    versionId: id,
    dependencies: {
      minecraft,
      [loader === 'fabric' ? 'fabric-loader' : loader]: original ? '0.16.0' : '0.17.2',
    },
    files,
  };
  return storedZip('modrinth.index.json', Buffer.from(JSON.stringify(index)), [
    ['overrides/config/trails.toml', Buffer.from('trails = 1')],
    ['server-overrides/config/trails.toml', Buffer.from(original ? 'trails = 2' : 'trails = 3')],
    ['client-overrides/graphics.ini', Buffer.from(id)],
    ['overrides/config/huts.json', Buffer.from('{}')],
  ]);
}

function packBuild(id, number, day, loader, channel = 'release', games = ['26.1.1']) {
  const filename = `alpine-trails-${number}.mrpack`;
  const path = `/data/${pack.id}/versions/${id}/${filename}`;
  const bytes = packArchive(id, loader, games[0]);
  archives.set(path, bytes);
  return {
    id,
    project_id: pack.id,
    name: `${pack.title} ${number}`,
    version_number: number,
    date_published: `2026-05-${day}T10:30:00Z`,
    version_type: channel,
    status: 'listed',
    game_versions: games,
    loaders: [loader],
    files: [
      {
        filename,
        url: `https://cdn.modrinth.com${path}`,
        primary: true,
        hashes: { sha512: createHash('sha512').update(bytes).digest('hex') },
        size: bytes.length,
      },
    ],
  };
}

// Deliberately unsorted. The highest label, newest publication and newest stable release
// all point to unsuitable builds for the original Fabric server.
const packBuilds = [
  packBuild('Trail100', '1.0.0', '01', 'fabric'),
  packBuild('Trail200', '2.0.0', '23', 'forge'),
  {
    ...packBuild('Trail110', '1.1.0', '14', 'fabric'),
    changelog: 'Start your client with the same version.',
  },
  {
    ...packBuild('Trail105', '1.0.5', '08', 'fabric'),
    changelog:
      'Move your items out of the quarry before updating. [Guide](https://example.invalid/guide)',
  },
  packBuild('Trail300', '3.0.0-beta', '28', 'fabric', 'beta'),
  packBuild('Trail210', '2.1.0', '24', 'fabric', 'release', ['26.1.2']),
];

const packHit = {
  project_id: pack.id,
  project_type: pack.project_type,
  slug: pack.slug,
  title: pack.title,
  description: pack.description,
  icon_url: null,
  downloads: pack.downloads,
  server_side: pack.server_side,
  client_side: pack.client_side,
  versions: pack.game_versions,
  author: searchHit.author,
};

function findProject(ref) {
  const decoded = decodeURIComponent(ref);
  return [project, pack].find((item) => decoded === item.id || decoded.toLowerCase() === item.slug);
}

function send(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    // The client reads these to pace itself; a generous budget keeps it from ever sleeping.
    'x-ratelimit-limit': '300',
    'x-ratelimit-remaining': '299',
    'x-ratelimit-reset': '60',
  });
  response.end(payload);
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://stub.invalid');
  // Tolerates the `/v2` prefix so the base URL can be given with or without it.
  const path = url.pathname.replace(/^\/v2/, '');

  if (path === '/health') return send(response, 200, { ok: true });
  const archive = archives.get(path);
  if (archive) {
    response.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': archive.length,
    });
    return response.end(archive);
  }

  if (path === '/search') {
    const query = (url.searchParams.get('query') ?? '').toLowerCase();
    // Substring on the words a person would actually type. Everything else finds nothing,
    // which is itself a state the browser has to render.
    const packs = url.searchParams.get('facets')?.includes('project_type:modpack');
    const candidate = packs ? packHit : searchHit;
    const hit =
      candidate.title.toLowerCase().includes(query) || candidate.slug.includes(query)
        ? [candidate]
        : [];
    return send(response, 200, {
      hits: hit,
      offset: 0,
      limit: Number(url.searchParams.get('limit') ?? 20),
      total_hits: hit.length,
    });
  }

  const projectMembers = /^\/project\/([^/]+)\/members$/.exec(path);
  if (projectMembers) {
    return findProject(projectMembers[1])
      ? send(response, 200, members)
      : send(response, 404, { error: 'not_found' });
  }

  const projectVersions = /^\/project\/([^/]+)\/version$/.exec(path);
  if (projectVersions) {
    const match = findProject(projectVersions[1]);
    return match
      ? send(response, 200, match === pack ? packBuilds : [version])
      : send(response, 404, { error: 'not_found' });
  }

  const projectDetail = /^\/project\/([^/]+)$/.exec(path);
  if (projectDetail) {
    const match = findProject(projectDetail[1]);
    return match ? send(response, 200, match) : send(response, 404, { error: 'not_found' });
  }

  const versionDetail = /^\/version\/([^/]+)$/.exec(path);
  if (versionDetail) {
    const match = [version, ...packBuilds].find(
      (build) => build.id === decodeURIComponent(versionDetail[1]),
    );
    return match ? send(response, 200, match) : send(response, 404, { error: 'not_found' });
  }

  send(response, 404, { error: 'not_found', path });
});

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`modrinth stub listening on http://127.0.0.1:${PORT}\n`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
