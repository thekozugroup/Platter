import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const revision = 'a9'.repeat(20);
const digest = 'sha256:' + '9d'.repeat(32);
const image = 'ghcr.io/some-org/node-admin@' + digest;

function render(t, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'platter-release-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(
    join(cwd, 'CHANGELOG.md'),
    [
      '## [Unreleased]',
      'Not shipped yet',
      '## [1x2x3]',
      'Wrong section',
      '## [1.2.3] — 2026-10-17',
      '',
      '### Updated',
      'Keep this.',
      '## [1.2.2]',
      'An earlier change.',
      '[1.2.3]: https://example.org',
    ].join('\r\n'),
  );
  return spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./release-notes.mjs', import.meta.url))],
    {
      cwd,
      encoding: 'utf8',
      env: {
        GITHUB_REPOSITORY: 'Some-Org/Node-Admin',
        REVISION: revision,
        DIGEST: digest,
        TAG: 'v1.2.3',
        ...options,
      },
    },
  );
}

test('matches the exact section and pairs the verified installer with the published digest', (t) => {
  const { stdout, status, stderr } = render(t);
  assert.equal(status, 0, stderr);
  assert.ok(stdout.startsWith('### Updated\nKeep this.\n\n---\n'));
  assert.ok(
    stdout.includes(`https://raw.githubusercontent.com/Some-Org/Node-Admin/${revision}/install.sh`),
  );
  assert.ok(stdout.includes(`sh ./platter-install.sh --image ${image}`));
  assert.ok(stdout.includes(`PLATTER_IMAGE=${image}`));
  assert.ok(stdout.includes(`docker pull ${image}`));
  assert.doesNotMatch(stdout, /main\/|:latest|earlier change/);
});

test('prereleases without notes link to their own tree and never to a mutable tag', (t) => {
  const { stdout, status, stderr } = render(t, { TAG: 'v1.2.3-rc.1' });
  assert.equal(status, 0, stderr);
  assert.ok(stdout.includes(`/blob/${revision}/CHANGELOG.md`));
  assert.doesNotMatch(stdout, /Keep this|\/main\/|:latest/);
  assert.ok(stdout.includes(`--image ${image}`));
});

test('omits changelog link references after the final section', (t) => {
  const { stdout, status, stderr } = render(t, { TAG: 'v1.2.2' });
  assert.equal(status, 0, stderr);
  assert.ok(stdout.startsWith('An earlier change.\n\n---\n'));
  assert.doesNotMatch(stdout, /example\.org/);
});

test('refuses to print install commands with missing or invalid release metadata', (t) => {
  for (const input of [
    { TAG: 'v1.2.3 test' },
    { DIGEST: '' },
    { DIGEST: 'sha256:abc' },
    { REVISION: 'main' },
    { GITHUB_REPOSITORY: 'some-org/not a name' },
  ]) {
    const result = render(t, input);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
});
