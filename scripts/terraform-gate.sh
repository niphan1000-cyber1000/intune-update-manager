#!/usr/bin/env bash
set -euo pipefail

# R3.1: Terraform Quality Gate Script
# Validates HCL structure, Azure provider rules, and security baselines.
# Usage: ./scripts/terraform-gate.sh [infra/terraform]

TF_DIR="${1:-infra/terraform}"

if [[ ! -d "${TF_DIR}" ]]; then
  echo "ERROR: Terraform directory not found: ${TF_DIR}" >&2
  exit 1
fi

echo "[Terraform Gate] Checking ${TF_DIR}..."

# Reject any legacy GCP providers/resources inside Azure IaC directory
if grep -rnE "google_|hashicorp/google" "${TF_DIR}"/*.tf >/dev/null 2>&1; then
  echo "ERROR: Legacy GCP resources detected in Azure Terraform directory!" >&2
  exit 1
fi

if command -v terraform >/dev/null 2>&1; then
  terraform -chdir="${TF_DIR}" fmt -check -recursive -diff
  terraform -chdir="${TF_DIR}" init -backend=false -input=false >/dev/null
  terraform -chdir="${TF_DIR}" validate
  echo "[Terraform Gate] terraform fmt & validate PASSED."
else
  echo "[Terraform Gate] terraform binary not installed locally; running static HCL & security policy checks..."
  node -e '
    const fs = require("fs");
    const path = require("path");
    const dir = process.argv[1];
    const files = fs.readdirSync(dir).filter(f => f.endsWith(".tf"));
    if (files.length === 0) throw new Error("No .tf files found");
    const combined = files.map(f => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
    const checks = [
      ["azurerm provider", /provider\s+"azurerm"/],
      ["Isolated VNet", /resource\s+"azurerm_virtual_network"\s+"main"/],
      ["Private Postgres delegated subnet", /delegated_subnet_id\s+=\s+azurerm_subnet\.postgres\.id/],
      ["Private DNS zone for Postgres", /privatelink\.postgres\.database\.azure\.com/],
      ["TLS secure transport ON", /require_secure_transport/],
      ["Key Vault RBAC enabled", /rbac_authorization_enabled\s*=\s*true/],
      ["Key Vault network ACL Deny", /network_acls\s*\{[\s\S]*default_action\s*=\s*"Deny"/],
      ["Container App Key Vault secret reference", /key_vault_secret_id\s+=/],
      ["ACR admin password disabled", /admin_enabled\s+=\s+false/],
      ["Managed Identity AcrPull", /role_definition_name\s*=\s*"AcrPull"/],
      ["No insecure Container App ingress", /allow_insecure_connections\s*=\s*false/],
      ["Storage HTTPS only", /https_traffic_only_enabled\s*=\s*true/],
      ["Storage public network access disabled", /public_network_access_enabled\s*=\s*false/],
      ["Storage network rules Deny", /network_rules\s*\{[\s\S]*default_action\s*=\s*"Deny"/],
      ["Private DR backup container", /container_access_type\s*=\s*"private"/],
      ["Monitor Action Group", /resource\s+"azurerm_monitor_action_group"\s+"ops"/],
      ["Container Apps DB Migration Job", /resource\s+"azurerm_container_app_job"\s+"db_migrate"/],
      ["Migration Job uses migrate.mjs", /"migrate\.mjs"/],
      ["API disables runtime DDL race", /SKIP_RUNTIME_MIGRATIONS/],
      ["Break-Glass Key Vault Secret", /break-glass-passphrase/],
      ["Terraform Azure Remote Backend", /backend\s+"azurerm"/],
      ["Terraform Remote Backend Entra RBAC", /use_azuread_auth\s*=\s*true/],
      ["Private ACR Premium SKU", /resource\s+"azurerm_container_registry"\s+"acr"[\s\S]*sku\s*=\s*"Premium"/],
      ["Private ACR public access disabled", /resource\s+"azurerm_container_registry"\s+"acr"[\s\S]*public_network_access_enabled\s*=\s*false/],
      ["Private ACR data endpoint enabled", /resource\s+"azurerm_container_registry"\s+"acr"[\s\S]*data_endpoint_enabled\s*=\s*true/],
      ["Private DNS zone for ACR", /privatelink\.azurecr\.io/],
      ["Private Endpoint for ACR", /resource\s+"azurerm_private_endpoint"\s+"acr"[\s\S]*subresource_names\s*=\s*\["registry"\]/],
      ["Private CI runner VNet subnet", /resource\s+"azurerm_subnet"\s+"ci_runner"/],
      ["Internal-only ingress secure default", /variable\s+"internal_only_ingress"[\s\S]*default\s*=\s*true/],
      ["WAF edge verification gate variable", /variable\s+"waf_edge_protected"[\s\S]*default\s*=\s*false/],
      ["Production external ingress precondition", /var\.environment\s*!=\s*"production"\s*\|\|\s*var\.internal_only_ingress\s*\|\|\s*var\.waf_edge_protected/],
    ];
    for (const [label, re] of checks) {
      if (!re.test(combined)) throw new Error("Missing Terraform baseline rule: " + label);
    }
    if (/for_each\s*=\s*[^\n]*\[\s*1\s*\]/.test(combined)) {
      throw new Error("Invalid dynamic for_each using numeric list literal [1]; use toset(...) instead");
    }
    console.log("[Terraform Gate] Static HCL baseline verification PASSED (" + files.length + " files).");
  ' "${TF_DIR}"
fi

BOOTSTRAP_DIR="${TF_DIR}/bootstrap"
if [[ -d "${BOOTSTRAP_DIR}" ]]; then
  echo "[Terraform Gate] Checking ${BOOTSTRAP_DIR}..."
  if command -v terraform >/dev/null 2>&1; then
    terraform -chdir="${BOOTSTRAP_DIR}" fmt -check -recursive -diff
    terraform -chdir="${BOOTSTRAP_DIR}" init -backend=false -input=false >/dev/null
    terraform -chdir="${BOOTSTRAP_DIR}" validate
  fi
  node -e '
    const fs = require("fs");
    const path = require("path");
    const dir = process.argv[1];
    const files = fs.readdirSync(dir).filter(f => f.endsWith(".tf"));
    if (files.length === 0) throw new Error("No .tf files found in bootstrap module");
    const combined = files.map(f => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
    const checks = [
      ["Bootstrap state versioning enabled", /versioning_enabled\s*=\s*true/],
      ["Bootstrap blob delete retention policy", /delete_retention_policy\s*\{[\s\S]*days\s*=\s*30/],
      ["Bootstrap container delete retention policy", /container_delete_retention_policy\s*\{[\s\S]*days\s*=\s*30/],
      ["Bootstrap shared access keys disabled", /shared_access_key_enabled\s*=\s*false/],
      ["Bootstrap infrastructure encryption enabled", /infrastructure_encryption_enabled\s*=\s*true/],
      ["Bootstrap storage network ACL Deny", /network_rules\s*\{[\s\S]*default_action\s*=\s*"Deny"/],
      ["Bootstrap private tfstate container", /container_access_type\s*=\s*"private"/],
      ["Bootstrap Entra RBAC Storage Blob Data Contributor", /role_definition_name\s*=\s*"Storage Blob Data Contributor"/],
    ];
    for (const [label, re] of checks) {
      if (!re.test(combined)) throw new Error("Missing Terraform bootstrap baseline rule: " + label);
    }
    console.log("[Terraform Gate] Bootstrap tfstate security baseline PASSED (" + files.length + " files).");
  ' "${BOOTSTRAP_DIR}"
fi

if command -v tflint >/dev/null 2>&1; then
  tflint --chdir="${TF_DIR}" --init >/dev/null 2>&1 || true
  tflint --chdir="${TF_DIR}"
fi

if command -v tfsec >/dev/null 2>&1; then
  tfsec "${TF_DIR}" --minimum-severity HIGH
fi

echo "[Terraform Gate] All checks passed."
