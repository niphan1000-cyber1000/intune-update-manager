import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

describe('R5.3.3: Private Azure Container Registry & VNet CI/CD Push/Pull Path', () => {
  it('disables public ACR access and provisions Premium Private Endpoint + Private DNS inside VNet', () => {
    const tfMain = fs.readFileSync(path.resolve('infra/terraform/main.tf'), 'utf8');
    const tfVars = fs.readFileSync(path.resolve('infra/terraform/variables.tf'), 'utf8');
    const tfOutputs = fs.readFileSync(path.resolve('infra/terraform/outputs.tf'), 'utf8');

    expect(tfMain).toMatch(
      /resource "azurerm_container_registry" "acr"[\s\S]*sku\s*=\s*"Premium"/
    );
    expect(tfMain).toMatch(
      /resource "azurerm_container_registry" "acr"[\s\S]*public_network_access_enabled\s*=\s*false/
    );
    expect(tfMain).toMatch(
      /resource "azurerm_container_registry" "acr"[\s\S]*admin_enabled\s*=\s*false/
    );
    expect(tfMain).toMatch(
      /resource "azurerm_container_registry" "acr"[\s\S]*anonymous_pull_enabled\s*=\s*false/
    );
    expect(tfMain).toMatch(
      /resource "azurerm_container_registry" "acr"[\s\S]*data_endpoint_enabled\s*=\s*true/
    );

    // Private DNS Zone + VNet Link + Private Endpoint
    expect(tfMain).toContain('name                = "privatelink.azurecr.io"');
    expect(tfMain).toContain('resource "azurerm_private_dns_zone_virtual_network_link" "acr"');
    expect(tfMain).toContain('resource "azurerm_private_endpoint" "acr"');
    expect(tfMain).toMatch(
      /resource "azurerm_private_endpoint" "acr"[\s\S]*subresource_names\s*=\s*\["registry"\]/
    );

    // CI/CD runner subnet + NSG rule permitting HTTPS 443 to Private Endpoints
    expect(tfVars).toContain('variable "ci_runner_subnet_prefix"');
    expect(tfMain).toContain('resource "azurerm_subnet" "ci_runner"');
    expect(tfMain).toContain('name                       = "AllowCiRunnerHttpsInbound"');

    // Container App & Migration Job wait on ACR Private Endpoint & DNS Link
    expect(tfMain).toMatch(
      /resource "azurerm_container_app" "app"[\s\S]*depends_on\s*=\s*\[[\s\S]*azurerm_private_endpoint\.acr/
    );
    expect(tfMain).toMatch(
      /resource "azurerm_container_app_job" "db_migrate"[\s\S]*depends_on\s*=\s*\[[\s\S]*azurerm_private_endpoint\.acr/
    );

    expect(tfOutputs).toContain('output "acr_private_endpoint_id"');
    expect(tfOutputs).toContain('output "acr_private_dns_zone"');
    expect(tfOutputs).toContain('output "ci_runner_subnet_id"');
  });

  it('verifies CI/CD deploy job runs on a private VNet runner and validates private RFC1918 ACR DNS before pushing', () => {
    const deployYml = fs.readFileSync(path.resolve('.github/workflows/azure-deploy.yml'), 'utf8');

    expect(deployYml).toContain("runs-on: ${{ vars.AZURE_PRIVATE_RUNNER || 'self-hosted' }}");
    expect(deployYml).toContain('Verify Private ACR network path & Private DNS resolution (R5.3.3)');
    expect(deployYml).toContain('publicNetworkAccess');
    expect(deployYml).toContain('if [ "${PUBLIC_ACCESS}" != "Disabled" ]');
    expect(deployYml).toContain('dns.lookup(host, { family: 4 })');
    expect(deployYml).toContain('privatelink.azurecr.io');

    const verifyIdx = deployYml.indexOf('Verify Private ACR network path & Private DNS resolution (R5.3.3)');
    const pushIdx = deployYml.indexOf('docker push');
    const migrateIdx = deployYml.indexOf('az containerapp job start');

    expect(verifyIdx).toBeGreaterThan(-1);
    expect(pushIdx).toBeGreaterThan(verifyIdx);
    expect(migrateIdx).toBeGreaterThan(pushIdx);
  });

  it('enforces Private ACR baseline checks in terraform-gate.sh', () => {
    const tfGate = fs.readFileSync(path.resolve('scripts/terraform-gate.sh'), 'utf8');

    expect(tfGate).toContain('Private ACR Premium SKU');
    expect(tfGate).toContain('Private ACR public access disabled');
    expect(tfGate).toContain('Private DNS zone for ACR');
    expect(tfGate).toContain('Private Endpoint for ACR');
    expect(tfGate).toContain('Private CI runner VNet subnet');
  });
});
