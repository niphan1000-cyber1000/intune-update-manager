import fs from 'fs';
import { describe, expect, it } from 'vitest';

const read = (f: string) => fs.readFileSync(f, 'utf8');

describe('Container registry and CI/CD push path', () => {
  it('keeps ACR credential-free: no admin user, no anonymous pull, Managed Identity AcrPull', () => {
    const tf = read('infra/terraform/main.tf');
    expect(tf).toMatch(/admin_enabled\s*=\s*false/);
    expect(tf).toMatch(/anonymous_pull_enabled\s*=\s*false/);
    expect(tf).toContain('role_definition_name = "AcrPull"');
    expect(tf).not.toContain('azurerm_private_endpoint" "acr"');
  });

  it('deploys from a GitHub-hosted runner and migrates before shifting traffic', () => {
    const yml = read('.github/workflows/azure-deploy.yml');
    expect(yml).not.toContain('self-hosted');
    const push = yml.indexOf('docker push');
    const migrate = yml.indexOf('az containerapp job start');
    const update = yml.indexOf('az containerapp update');
    expect(push).toBeGreaterThan(-1);
    expect(migrate).toBeGreaterThan(push);
    expect(update).toBeGreaterThan(migrate);
  });
});
