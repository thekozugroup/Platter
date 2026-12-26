import { readFileSync } from 'node:fs';

// Keep every shell command in a release tied to the tree and image the workflow tested.
const { TAG, GITHUB_REPOSITORY: repo, REVISION, DIGEST } = process.env;
if (!/^v\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*)?$/.test(TAG)) {
  throw new Error('Expected a release tag such as v0.2.0 or v0.2.0-rc.1');
}
if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo) || !/^[0-9a-f]{40}$/.test(REVISION)) {
  throw new Error('Expected a GitHub repository and the verified commit');
}
if (!/^sha256:[0-9a-f]{64}$/.test(DIGEST)) throw new Error('Expected a published image digest');

const version = TAG.slice(1);
const lines = readFileSync('CHANGELOG.md', 'utf8').split(/\r?\n/);
const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
const section = [];
for (const line of start < 0 ? [] : lines.slice(start + 1)) {
  if (/^##\s|^\[[^\]]+\]:\s/.test(line)) break;
  section.push(line);
}
const body = section.join('\n').trim();
const tree = `https://github.com/${repo}/blob/${REVISION}`;
const installer = `https://raw.githubusercontent.com/${repo}/${REVISION}/install.sh`;
const image = `ghcr.io/${repo.toLowerCase()}@${DIGEST}`;
process.stdout.write(
  [
    body || `See [CHANGELOG.md](${tree}/CHANGELOG.md) for this release.`,
    '',
    '---',
    '',
    '### Fresh installation',
    '',
    'Run these commands in a terminal on the Docker host. Review the installation directory and port before continuing.',
    '',
    '```sh',
    `curl -fsSL ${installer} -o platter-install.sh &&`,
    `  sh ./platter-install.sh --image ${image}`,
    '```',
    '',
    '### Upgrade an existing installation',
    '',
    `[Back up the data](${tree}/docs/DEPLOYMENT.md) before upgrading. The installer keeps your existing \`.env\`. To select this release, set \`PLATTER_IMAGE=${image}\` there before running this installer with your existing \`--dir\`.`,
    '',
    'To pull just the image for Linux on amd64 or arm64, run',
    '',
    '```sh',
    `docker pull ${image}`,
    '```',
    '',
  ].join('\n'),
);
