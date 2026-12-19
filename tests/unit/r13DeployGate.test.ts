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

  it('deploys the exact image that CI scanned, without rebuilding it', () => {
    expect(deploy).toMatch(/uses: \.\/\.github\/workflows\/ci\.yml\n\s+with:\n\s+export-image: true/);
    expect(deploy).not.toContain('docker build');
    expect(deploy).toContain('actions/download-artifact@v4');
    expect(deploy).toContain('docker load');
    expect(deploy).toContain('image-id.txt');

    const scan = ci.indexOf('image-ref: \'intune-update-manager:ci\'');
    const exportStep = ci.indexOf('docker save intune-update-manager:ci');
    expect(scan).toBeGreaterThan(-1);
    expect(exportStep).toBeGreaterThan(scan);
    expect(ci).toContain('actions/upload-artifact@v4');
    expect(ci.match(/if: \$\{\{ inputs\.export-image \}\}/g)).toHaveLength(2);

    const load = deploy.indexOf('docker load');
    const tag = deploy.indexOf('docker tag intune-update-manager:ci');
    const push = deploy.indexOf('docker push');
    expect(tag).toBeGreaterThan(load);
    expect(push).toBeGreaterThan(tag);
  });
});
