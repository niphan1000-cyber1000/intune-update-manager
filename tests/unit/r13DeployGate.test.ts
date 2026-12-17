import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => fs.readFileSync(path.resolve(file), 'utf8').replace(/\r\n/g, '\n');

describe('Deployment release gate', () => {
  const ci = read('.github/workflows/ci.yml');
  const deploy = read('.github/workflows/azure-deploy.yml');

  it('runs the whole CI workflow before deploying', () => {
    expect(ci).toMatch(/^ {2}workflow_call:/m);
    expect(deploy).toContain('uses: ./.github/workflows/ci.yml');
    expect(deploy).toContain('needs: [ci, quality-gate]');
  });

  it('does not let a gate be skipped or ignored', () => {
    for (const yml of [ci, deploy]) {
      expect(yml).not.toContain('continue-on-error');
      expect(yml).not.toMatch(/if:.*always\(\)/);
    }
    expect(ci.match(/trivy-action@/g)).toHaveLength(3);
  });
});
