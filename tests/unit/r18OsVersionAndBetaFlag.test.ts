import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeGraphDevice } from '../../server/services/syncWorker.ts';

const read = (file: string) => fs.readFileSync(path.resolve(file), 'utf8').replace(/\r\n/g, '\n');

describe('Windows 11 feature version from the OS build', () => {
  const versionOf = (osVersion: string) =>
    normalizeGraphDevice(
      { id: 'v-1', operatingSystem: 'Windows', osVersion, lastSyncDateTime: new Date().toISOString() },
      90
    ).windowsVersion;

  it.each([
    ['10.0.26200.6584', '25H2'],
    ['10.0.26100.4946', '24H2'],
    ['10.0.22631.4890', '23H2'],
    ['10.0.19045.5487', '22H2'],
  ])('maps %s to %s', (osVersion, expected) => {
    expect(versionOf(osVersion)).toBe(expected);
  });
});

describe('Terraform beta Graph opt-in', () => {
  it('passes the flag to the app and keeps it off by default', () => {
    const variables = read('infra/terraform/variables.tf');
    const block = variables.slice(variables.indexOf('variable "enable_wufb_ds_beta"'));
    expect(block.slice(0, block.indexOf('\n}\n'))).toMatch(/default\s*=\s*false/);
    expect(read('infra/terraform/main.tf')).toContain('value = tostring(var.enable_wufb_ds_beta)');
  });
});
