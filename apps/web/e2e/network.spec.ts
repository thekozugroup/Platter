import { test } from './support/fixtures';
import { changeFactoryPorts } from './support/satisfactory';

test('a Satisfactory server starts with paired ports and offers a read-only console', async ({
  owner,
  platter,
}) => {
  await changeFactoryPorts(owner, platter, false);
});
