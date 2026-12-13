import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DR_MAGIC,
  decryptFileAesGcm,
  encryptFileAesGcm,
  isAesGcmArchive,
} from '../../scripts/dr-crypto.mjs';

describe('R4.1 Enterprise Infrastructure & Authenticated DR Crypto', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('encrypts and decrypts DR archives with AES-256-GCM + scrypt and rejects tampering or wrong passphrase', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ium-dr-gcm-'));
    tempDirs.push(dir);

    const plainPath = path.join(dir, 'sample.dump');
    const encPath = path.join(dir, 'sample.dump.enc');
    const decPath = path.join(dir, 'restored.dump');
    const tamperedPath = path.join(dir, 'tampered.dump.enc');
    const tamperedOutPath = path.join(dir, 'tampered-restored.dump');
    const wrongPassOutPath = path.join(dir, 'wrong-pass.dump');

    const payload = Buffer.from(
      'PGDMP\x01\x0e\x00IntuneUpdateManager::R4.1::AES-256-GCM-Authenticated-Dump-Payload::'.repeat(12),
      'utf8'
    );
    fs.writeFileSync(plainPath, payload);

    const passphrase = 'r4-enterprise-dr-passphrase-min-32-chars!';
    await encryptFileAesGcm(plainPath, encPath, passphrase);

    expect(fs.existsSync(encPath)).toBe(true);
    expect(isAesGcmArchive(encPath)).toBe(true);
    expect(isAesGcmArchive(plainPath)).toBe(false);

    const rawEnc = fs.readFileSync(encPath);
    expect(rawEnc.subarray(0, DR_MAGIC.length).equals(DR_MAGIC)).toBe(true);

    // Valid round-trip decryption
    await decryptFileAesGcm(encPath, decPath, passphrase);
    expect(fs.readFileSync(decPath).equals(payload)).toBe(true);

    // 1-bit tamper in ciphertext must fail GCM authentication & leave no partial output
    const tampered = Buffer.from(rawEnc);
    tampered[tampered.length - 5] ^= 0x01;
    fs.writeFileSync(tamperedPath, tampered);

    await expect(decryptFileAesGcm(tamperedPath, tamperedOutPath, passphrase)).rejects.toThrow(
      /authentication or decryption failed/i
    );
    expect(fs.existsSync(tamperedOutPath)).toBe(false);

    // Wrong passphrase must fail GCM authentication & leave no partial output
    await expect(
      decryptFileAesGcm(encPath, wrongPassOutPath, 'completely-wrong-passphrase')
    ).rejects.toThrow(/authentication or decryption failed/i);
    expect(fs.existsSync(wrongPassOutPath)).toBe(false);
  });

  it('provisions isolated VNet, private PostgreSQL, Private Endpoints, Key Vault refs, and Managed Identity ACR pull in Terraform', () => {
    const tfMain = fs.readFileSync(path.resolve('infra/terraform/main.tf'), 'utf8');
    const tfVars = fs.readFileSync(path.resolve('infra/terraform/variables.tf'), 'utf8');
    const tfOutputs = fs.readFileSync(path.resolve('infra/terraform/outputs.tf'), 'utf8');
    const drBackup = fs.readFileSync(path.resolve('scripts/dr-backup.sh'), 'utf8');
    const drRunbook = fs.readFileSync(
      path.resolve('docs/operations/disaster-recovery-runbook.md'),
      'utf8'
    );

    // Network isolation & NSGs
    expect(tfMain).toContain('resource "azurerm_virtual_network" "main"');
    expect(tfMain).toContain('resource "azurerm_subnet" "container_apps"');
    expect(tfMain).toContain('resource "azurerm_subnet" "postgres"');
    expect(tfMain).toContain('resource "azurerm_subnet" "private_endpoints"');
    expect(tfMain).toContain('resource "azurerm_network_security_group" "postgres"');
    expect(tfMain).toContain('resource "azurerm_network_security_group" "private_endpoints"');
    expect(tfMain).toContain('infrastructure_subnet_id       = azurerm_subnet.container_apps.id');

    // Private PostgreSQL with Private DNS & SSL required
    expect(tfMain).toContain('delegated_subnet_id           = azurerm_subnet.postgres.id');
    expect(tfMain).toContain('private_dns_zone_id           = azurerm_private_dns_zone.postgres.id');
    expect(tfMain).toContain('privatelink.postgres.database.azure.com');
    expect(tfVars).toMatch(/variable "allow_public_postgres_access"[\s\S]*default\s+=\s+false/);

    // Private Endpoints for Key Vault & DR Storage Blob
    expect(tfMain).toContain('resource "azurerm_private_endpoint" "key_vault"');
    expect(tfMain).toContain('privatelink.vaultcore.azure.net');
    expect(tfMain).toContain('resource "azurerm_private_endpoint" "dr_storage_blob"');
    expect(tfMain).toContain('privatelink.blob.core.windows.net');

    // User-Assigned Managed Identity, Key Vault secret refs & passwordless ACR AcrPull
    expect(tfMain).toContain('resource "azurerm_user_assigned_identity" "app"');
    expect(tfMain).toContain('resource "azurerm_container_registry" "acr"');
    expect(tfMain).toContain('admin_enabled                 = false');
    expect(tfMain).toContain('anonymous_pull_enabled        = false');
    expect(tfMain).toContain('role_definition_name = "AcrPull"');
    expect(tfMain).toContain('key_vault_secret_id = azurerm_key_vault_secret.database_url.versionless_id');
    expect(tfMain).toContain('key_vault_secret_id = azurerm_key_vault_secret.session_secret.versionless_id');
    expect(tfMain).toContain('key_vault_secret_id = azurerm_key_vault_secret.azure_client_secret.versionless_id');
    expect(tfMain).toContain('key_vault_secret_id = azurerm_key_vault_secret.backup_encryption_key.versionless_id');

    expect(tfOutputs).toContain('output "vnet_id"');
    expect(tfOutputs).toContain('output "acr_login_server"');
    expect(tfOutputs).toContain('output "container_app_identity_id"');

    expect(drBackup).toContain('"encryption": "${ENCRYPTION_MODE}"');
    expect(drBackup).toContain('ENCRYPTION_MODE="aes-256-gcm-scrypt"');
    expect(drRunbook).toContain('AES-256-GCM');
    expect(drRunbook).toContain('dr-crypto.mjs');
  });
});
