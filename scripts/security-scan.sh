#!/usr/bin/env bash
set -euo pipefail

# R3.2: Automated Static Security, Secret-Leak & Container Hardening Scanner
# Usage: ./scripts/security-scan.sh [--skip-audit]

SKIP_AUDIT=false
if [[ "${1:-}" == "--skip-audit" ]]; then
  SKIP_AUDIT=true
fi

echo "[Security Scan] 1/5 Checking for leaked private secrets with VITE_ client prefix..."
if grep -rnE "VITE_(AZURE_CLIENT_SECRET|SESSION_SECRET|DATABASE_URL|DEMO_ADMIN_PASSCODE|METRICS_SCRAPE_TOKEN|BACKUP_ENCRYPTION_KEY|ALERT_WEBHOOK_URL)" src/ .env.example server/; then
  echo "ERROR: Private backend secret exposed with VITE_ prefix!" >&2
  exit 1
fi

echo "[Security Scan] 2/5 Scanning source tree for committed private keys or hardcoded cloud secrets..."
if grep -rnE "-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----" src/ server/ infra/ scripts/ 2>/dev/null; then
  echo "ERROR: Private key material detected in repository!" >&2
  exit 1
fi

echo "[Security Scan] 3/5 Running static SAST patterns (XSS sinks / dynamic code execution)..."
if grep -rnE "dangerouslySetInnerHTML|\.innerHTML\s*=|\beval\s*\(|new Function\s*\(" src/ server/; then
  echo "ERROR: Unsafe DOM injection or dynamic eval pattern detected!" >&2
  exit 1
fi

echo "[Security Scan] 4/6 Verifying hardened non-root Dockerfile runtime..."
if ! grep -qE "^USER node" Dockerfile; then
  echo "ERROR: Dockerfile must enforce non-root USER node!" >&2
  exit 1
fi

echo "[Security Scan] 5/6 Ensuring no Terraform state, plan, tfvars, or backend.hcl files are committed..."
TF_FORBIDDEN=$(find infra -path "*/.terraform/*" -prune -o \( -name "*.tfstate" -o -name "*.tfstate.*" -o -name "*.tfplan" -o -name "backend.hcl" -o \( -name "*.tfvars" ! -name "*.tfvars.example" \) \) -print 2>/dev/null || true)
if [[ -n "${TF_FORBIDDEN}" ]]; then
  echo "ERROR: Forbidden Terraform state/secret artifacts detected in repository:" >&2
  echo "${TF_FORBIDDEN}" >&2
  exit 1
fi

if [[ "${SKIP_AUDIT}" != "true" ]]; then
  echo "[Security Scan] 6/6 Running dependency vulnerability audit (high/critical)..."
  if command -v bun >/dev/null 2>&1; then
    bun audit --audit-level=high
  else
    npm audit --audit-level=high
  fi
else
  echo "[Security Scan] 6/6 Dependency audit skipped via --skip-audit."
fi

echo "[Security Scan] All security checks passed."
