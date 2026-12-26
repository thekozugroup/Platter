import { createHash } from 'node:crypto';

/**
 * A Paper plugin, so `installTargetFor('PAPER', ['paper','spigot','bukkit'])` resolves to
 * `plugins/` and the review panel can say exactly which directory it would write to.
 *
 * No dependencies: the resolver walks required dependencies, and the property this journey
 * asserts is the approval gate, not the graph walk.
 */
const PROJECT_ID = 'PLTRSTUB';
const SLUG = 'lantern-lights';
const TITLE = 'Lantern Lights';
const VERSION_ID = 'Lantern1';
const VERSION_NUMBER = '1.4.0';
const FILENAME = 'lantern-lights-1.4.0.jar';
export const artifact = Buffer.alloc(481_027, 0x2a);

// The API test intercepts this exact URL and serves inert bytes. Browser
// tests leave the proposal unapproved, so neither suite needs the CDN.
const DOWNLOAD_URL = `https://cdn.modrinth.com/data/${PROJECT_ID}/versions/${VERSION_ID}/${FILENAME}`;

const SUMMARY = 'Placeable lanterns that keep mobs from spawning in a radius you choose.';
const AUTHOR = 'e2e-fixtures';

export const project = {
  id: PROJECT_ID,
  slug: SLUG,
  project_type: 'plugin',
  title: TITLE,
  description: SUMMARY,
  body: [
    '## What it does',
    '',
    'Placeable lanterns that keep hostile mobs from spawning within a radius you choose.',
    '',
    '- Configurable spawn-proofing radius',
    '- Survives a world reload',
    '',
    '_A fixture used by Platter’s end-to-end suite. Not a real plugin._',
  ].join('\n'),
  categories: ['utility'],
  additional_categories: [],
  game_versions: ['1.21', '1.21.1'],
  loaders: ['paper', 'spigot', 'bukkit'],
  downloads: 128_400,
  followers: 3_120,
  icon_url: null,
  issues_url: null,
  source_url: null,
  wiki_url: null,
  discord_url: null,
  updated: '2026-07-14T09:12:00Z',
  client_side: 'unsupported',
  server_side: 'required',
  license: { id: 'MIT', name: 'MIT License', url: null },
  donation_urls: [],
  gallery: [],
};

export const version = {
  id: VERSION_ID,
  project_id: PROJECT_ID,
  name: `Lantern Lights ${VERSION_NUMBER}`,
  version_number: VERSION_NUMBER,
  changelog: 'Fixes a leak when a lantern is broken while a chunk is unloading.',
  date_published: '2026-07-14T09:12:00Z',
  downloads: 41_002,
  version_type: 'release',
  status: 'listed',
  environment: 'server_only',
  game_versions: ['1.21', '1.21.1'],
  loaders: ['paper', 'spigot', 'bukkit'],
  files: [
    {
      filename: FILENAME,
      url: DOWNLOAD_URL,
      size: artifact.length,
      primary: true,
      hashes: {
        sha512: createHash('sha512').update(artifact).digest('hex'),
        sha1: createHash('sha1').update(artifact).digest('hex'),
      },
    },
  ],
  dependencies: [],
};

export const searchHit = {
  project_id: PROJECT_ID,
  project_type: 'plugin',
  slug: SLUG,
  title: TITLE,
  description: SUMMARY,
  author: AUTHOR,
  categories: ['utility', 'paper'],
  display_categories: ['utility'],
  versions: ['1.21', '1.21.1'],
  downloads: 128_400,
  follows: 3_120,
  icon_url: null,
  date_modified: '2026-07-14T09:12:00Z',
  license: 'MIT',
  client_side: 'unsupported',
  server_side: 'required',
};

export const members = [{ role: 'Owner', user: { username: AUTHOR, name: AUTHOR } }];
