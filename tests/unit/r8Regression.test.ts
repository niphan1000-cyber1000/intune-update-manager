import fs from 'fs';
import { describe, it, expect } from 'vitest';

const read = (f: string) => fs.readFileSync(f, 'utf8');

describe('R8 regressions', () => {
  it('never lets a client-supplied correlation id own a lock', () => {
    expect(read('server/routes/api.ts')).not.toMatch(/lockOwner:\s*req\./);
  });

  it('does not borrow another group id for the all-devices fallback', () => {
    expect(read('server/services/syncWorker.ts')).not.toContain('syncedGroups[0]');
  });
});
