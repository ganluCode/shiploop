import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { abandonedUpgradePaths } from '../../../scripts/cleanup-abandoned-upgrade-backups.ts';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';

const boxes: ReturnType<typeof createTempSandbox>[] = [];
afterEach(() => { for (const box of boxes.splice(0)) box.cleanup(); });
const id = '12345678-1234-1234-1234-123456789abc';
it('selects only old temporary upgrade copies from an older schema, preserving ready backups and fresh work', () => {
  const box = createTempSandbox(); boxes.push(box); const root = realpathSync(box.path);
  const old = new Date(Date.now() - 7200000);
  function directory(area: string, name: string, fresh = false) {
    const path = join(root, area, name); mkdirSync(path, { recursive: true });
    if (!fresh) utimesSync(path, old, old);
    return path;
  }
  const abandoned = directory('backups', `.upgrade-v80-${id}.${id}.staging`);
  const snapshot = directory('backup-snapshots', `upgrade-v80-${id}`);
  directory('backups', `upgrade-v80-${id}`);
  directory('backups', `.upgrade-v81-${id}.${id}.staging`);
  directory('backups', `.upgrade-v79-${id}.${id}.staging`, true);
  const published = directory('backups', `.upgrade-v78-${id}.${id}.staging`);
  writeFileSync(join(published, 'manifest.json'), '{}'); utimesSync(published, old, old);
  symlinkSync(snapshot, join(root, 'backup-snapshots', `upgrade-v79-${id}`));
  expect(abandonedUpgradePaths(root, 81).sort()).toEqual([abandoned, snapshot].sort());
});
