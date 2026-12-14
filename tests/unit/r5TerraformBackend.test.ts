import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

describe('R5.3.2: Terraform Azure Remote State Backend & Secret Governance', () => {
  it('configures backend "azurerm" with Entra ID RBAC authentication (use_azuread_auth = true) in main.tf', () => {
    const tfMain = fs.readFileSync(path.resolve('infra/terraform/main.tf'), 'utf8');

    expect(tfMain).toMatch(/terraform\s*\{[\s\S]*backend\s+"azurerm"\s*\{[\s\S]*use_azuread_auth\s*=\s*true[\s\S]*\}/);
  });

  it('provisions isolated bootstrap tfstate storage with versioning, 30-day soft delete, disabled shared keys, and RBAC', () => {
    const bootstrapTf = fs.readFileSync(path.resolve('infra/terraform/bootstrap/main.tf'), 'utf8');

    expect(bootstrapTf).toContain('resource "azurerm_storage_account" "tfstate"');
    expect(bootstrapTf).toContain('versioning_enabled = true');
    expect(bootstrapTf).toMatch(/delete_retention_policy\s*\{[\s\S]*days\s*=\s*30/);
    expect(bootstrapTf).toMatch(/container_delete_retention_policy\s*\{[\s\S]*days\s*=\s*30/);
    expect(bootstrapTf).toContain('shared_access_key_enabled         = false');
    expect(bootstrapTf).toContain('infrastructure_encryption_enabled = true');
    expect(bootstrapTf).toContain('https_traffic_only_enabled        = true');
    expect(bootstrapTf).toMatch(/network_rules\s*\{[\s\S]*default_action\s*=\s*"Deny"/);
    expect(bootstrapTf).toContain('container_access_type = "private"');
    expect(bootstrapTf).toContain('role_definition_name = "Storage Blob Data Contributor"');
  });

  it('provides backend.hcl.example with use_azuread_auth and private tfstate container defaults', () => {
    const example = fs.readFileSync(path.resolve('infra/terraform/backend.hcl.example'), 'utf8');

    expect(example).toContain('container_name       = "tfstate"');
    expect(example).toContain('use_azuread_auth     = true');
    expect(example).toContain('Never commit backend.hcl');
  });

  it('blocks Terraform state, plan, tfvars, and backend.hcl leaks in .gitignore and security-scan.sh', () => {
    const gitignore = fs.readFileSync(path.resolve('.gitignore'), 'utf8');
    const securityScan = fs.readFileSync(path.resolve('scripts/security-scan.sh'), 'utf8');

    expect(gitignore).toContain('*.tfstate');
    expect(gitignore).toContain('*.tfstate.*');
    expect(gitignore).toContain('*.tfplan');
    expect(gitignore).toContain('*.tfvars');
    expect(gitignore).toContain('!*.tfvars.example');
    expect(gitignore).toContain('.terraform/');
    expect(gitignore).toContain('backend.hcl');

    expect(securityScan).toContain('*.tfstate');
    expect(securityScan).toContain('*.tfplan');
    expect(securityScan).toContain('backend.hcl');
    expect(securityScan).toContain('*.tfvars');
  });

  it('enforces remote backend and bootstrap policies in terraform-gate.sh', () => {
    const tfGate = fs.readFileSync(path.resolve('scripts/terraform-gate.sh'), 'utf8');

    expect(tfGate).toContain('backend\\s+"azurerm"');
    expect(tfGate).toContain('use_azuread_auth\\s*=\\s*true');
    expect(tfGate).toContain('BOOTSTRAP_DIR="${TF_DIR}/bootstrap"');
    expect(tfGate).toContain('versioning_enabled\\s*=\\s*true');
    expect(tfGate).toContain('Storage Blob Data Contributor');
  });
});
