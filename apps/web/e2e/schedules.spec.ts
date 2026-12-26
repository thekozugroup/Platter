import { test } from './support/fixtures';
import { scheduledBackup } from './support/scheduled-backup';

test('a paused schedule makes a real offline backup and keeps it after schedule deletion', async ({
  owner,
  platter,
}) => {
  await scheduledBackup(owner, platter, false);
});
