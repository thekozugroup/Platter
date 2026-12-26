import { test } from './support/fixtures';
import { exerciseModpack } from './support/modpack';

test('a Modrinth pack keeps its exact version until an operator stages an update', async ({
  owner,
  platter,
}) => {
  await exerciseModpack(owner, platter, false);
});
