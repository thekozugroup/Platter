import { describe, expect, it } from 'vitest';
import { modpackJavaVersions, requiresJava25 } from '../domain.js';
import {
  modpackProjectRefSchema,
  parseModrinthReference,
  modpackSearchQuerySchema,
  pinModpackRequestSchema,
} from '../schemas/modpack.js';

describe('Modrinth modpack contracts', () => {
  it('bounds search and permits browsing without a query', () => {
    expect(modpackSearchQuerySchema.parse({})).toEqual({ q: '', offset: 0, limit: 12 });
    expect(modpackSearchQuerySchema.parse({ q: '  Create  ', offset: '12' }).q).toBe('Create');
    for (const query of [{ limit: 31 }, { offset: -1 }, { offset: 1.5 }, { q: 'a'.repeat(121) }]) {
      expect(modpackSearchQuerySchema.safeParse(query).success).toBe(false);
    }
  });

  it('accepts a single project reference, never a URL or path segment', () => {
    expect(modpackProjectRefSchema.parse('my-pack_1.2')).toBe('my-pack_1.2');
    for (const ref of [
      '',
      '.',
      '..',
      '../project',
      '%2F',
      'a?b',
      'https://modrinth.com/modpack/a',
    ]) {
      expect(modpackProjectRefSchema.safeParse(ref).success).toBe(false);
    }
  });

  it('pins only an exact ID and requires an explicit prior version, including null', () => {
    const pin = { projectId: 'pack0001', versionId: 'ver00001', expectedVersion: null };
    expect(pinModpackRequestSchema.parse(pin)).toEqual(pin);
    const invalid = [
      { expectedVersion: undefined },
      { expectedVersion: '' },
      { projectId: 'a-slug' },
      { versionId: '1.2.3' },
      { versionId: 'latest' },
      { loader: 'paper' },
      { variables: { TYPE: 'CUSTOM' } },
    ];
    for (const patch of invalid) {
      expect(pinModpackRequestSchema.safeParse({ ...pin, ...patch }).success).toBe(false);
    }
  });
});

describe('Minecraft runtime selection', () => {
  it.each([
    ['1.12.2', ['8']],
    ['1.16.5', ['8']],
    ['1.17', ['16']],
    ['1.17.1', ['16']],
    ['1.18', ['17', '21', '25']],
    ['1.20', ['17', '21', '25']],
    ['1.20.4', ['17', '21', '25']],
    ['1.20.5-pre1', ['21', '25']],
    ['1.20.5', ['21', '25']],
    ['1.21.11', ['21', '25']],
    ['26.1', ['25']],
    ['26.2-rc1', ['25']],
    ['LATEST', ['21', '25']],
    ['25w05a', ['21', '25']],
  ] as const)('offers the matching runtime first for %s', (version, choices) => {
    expect(modpackJavaVersions(version)).toEqual(choices);
  });

  it('selects Java 25 for the 26.1 release line and later', () => {
    for (const version of ['26.1', '26.1.1', '26.1-rc1', '26.2-pre2', '27.1']) {
      expect(requiresJava25(version)).toBe(true);
    }
  });
  it('leaves older versions and moving aliases alone', () => {
    for (const version of ['1.21.1', '1.21.11', '25w05a', 'LATEST', 'SNAPSHOT', '26.0', 'bad']) {
      expect(requiresJava25(version)).toBe(false);
    }
  });
});

describe('Modrinth project and release links', () => {
  it('normalizes public pack links, preserving encoded release numbers', () => {
    expect(parseModrinthReference('  sky-isles ')).toEqual({ ref: 'sky-isles' });
    expect(
      parseModrinthReference('https://modrinth.com/modpack/sky-isles/versions?g=1.21.1'),
    ).toEqual({ ref: 'sky-isles' });
    expect(
      parseModrinthReference('https://www.modrinth.com/modpack/sky-isles/version/1.0%2Bgame/#info'),
    ).toEqual({ ref: 'sky-isles', version: '1.0+game' });
  });
  it('rejects unsupported origins, credentials, ambiguous paths and malformed escapes', () => {
    for (const ref of [
      'https://wrongmodrinth.com/modpack/sky',
      'https://modrinth.com@other.example/modpack/sky',
      'https://modrinth.com:8080/modpack/sky',
      'https://modrinth.com/mod/sky',
      'https://modrinth.com/modpack/../modpack/sky',
      'https://modrinth.com/modpack/sky/version/%2f',
      'https://modrinth.com/modpack/sky/version/%f',
      'https://modrinth.com/modpack/sky/version/..',
    ]) {
      expect(parseModrinthReference(ref)).toBeNull();
    }
  });
});
