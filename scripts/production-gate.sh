#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Intune Update Manager — Automated Production Release Quality Gate
# Enforces enterprise security, compilation, test suites, SLA, IaC, and DR crypto.
# Usage: ./scripts/production-gate.sh [--skip-audit]
# ==============================================================================

echo "======================================================================"
echo " Starting Intune Update Manager Production Release Gate"
echo " Timestamp: $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
echo " Node Version: $(node -v)"
echo " Environment Target: Production (Azure Container Apps)"
echo "======================================================================"

GATES_PASSED=0
TOTAL_GATES=8

record_pass() {
  local gate_name="$1"
  GATES_PASSED=$((GATES_PASSED + 1))
  echo "[PASS] Gate ${GATES_PASSED}/${TOTAL_GATES}: ${gate_name}"
}

# ------------------------------------------------------------------------------
# Gate 1: Static SAST & Secret Leak Scanner
# ------------------------------------------------------------------------------
echo ""
echo ">> Running Gate 1: Static Security & Secret Audit..."
bash scripts/security-scan.sh "${1:-}"
record_pass "Static SAST & Secret Leak Scan"

# ------------------------------------------------------------------------------
# Gate 2: Strict TypeScript Type-Check
# ------------------------------------------------------------------------------
echo ""
echo ">> Running Gate 2: TypeScript Strict Compilation Check..."
npm run lint
record_pass "TypeScript Strict Type Safety (tsc --noEmit)"

# ------------------------------------------------------------------------------
# Gate 3: Vitest Automated Test Suite
# ------------------------------------------------------------------------------
echo ""
echo ">> Running Gate 3: Vitest Unit, Integration & Governance Test Suite..."
npm test
record_pass "Automated Regression Test Suite"

# ------------------------------------------------------------------------------
# Gate 4: Concurrent Load & Latency SLA Benchmark
# ------------------------------------------------------------------------------
echo ""
echo ">> Running Gate 4: High-Concurrency Load & Latency SLA Benchmark..."
npm run test:load
record_pass "High-Concurrency SLA Benchmark (300 req, p95 < 500ms, 0% error)"

# ------------------------------------------------------------------------------
# Gate 5: Production Frontend & Server Bundle Build
# ------------------------------------------------------------------------------
echo ""
echo ">> Running Gate 5: Production SPA & Server Artifact Build..."
npm run build
npm run build:server
test -f dist/index.html || { echo "ERROR: dist/index.html missing after build!" >&2; exit 1; }
test -f server.mjs || { echo "ERROR: server.mjs bundle missing after build!" >&2; exit 1; }
test -f migrate.mjs || { echo "ERROR: migrate.mjs bundle missing after build!" >&2; exit 1; }
record_pass "Production Artifacts (Vite SPA + server.mjs + migrate.mjs)"

# ------------------------------------------------------------------------------
# Gate 6: Terraform IaC Azure Security Gate
# ------------------------------------------------------------------------------
echo ""
echo ">> Running Gate 6: Terraform Cloud Infrastructure & Security Policy..."
npm run terraform:gate
record_pass "Terraform Azure IaC Security Policy Baseline"

# ------------------------------------------------------------------------------
# Gate 7: Authenticated DR Cryptography Self-Test
# ------------------------------------------------------------------------------
echo ""
echo ">> Running Gate 7: DR Authenticated Cryptography (AES-256-GCM + scrypt) Self-Test..."
node -e '
  import("./scripts/dr-crypto.mjs").then(async ({ encryptFileAesGcm, decryptFileAesGcm, isAesGcmArchive }) => {
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-gate-"));
    const srcFile = path.join(tmpDir, "sample.sql");
    const encFile = path.join(tmpDir, "sample.sql.enc");
    const decFile = path.join(tmpDir, "sample.dec.sql");
    const testSecret = "ProductionGateValidationPassphrase456!";
    const testPayload = "-- DR Test Dump: " + Date.now() + "\nSELECT * FROM system_audit_logs;";
    
    fs.writeFileSync(srcFile, testPayload, "utf8");
    await encryptFileAesGcm(srcFile, encFile, testSecret);
    if (!isAesGcmArchive(encFile)) throw new Error("Generated file lacks IUMDRGCM magic header");
    await decryptFileAesGcm(encFile, decFile, testSecret);
    const roundtrip = fs.readFileSync(decFile, "utf8");
    if (roundtrip !== testPayload) throw new Error("Decrypted payload mismatch");
    
    // Test tampering rejection
    const encBuf = fs.readFileSync(encFile);
    encBuf[encBuf.length - 1] ^= 0xff;
    fs.writeFileSync(encFile, encBuf);
    let tamperedRejected = false;
    try {
      await decryptFileAesGcm(encFile, decFile, testSecret);
    } catch {
      tamperedRejected = true;
    }
    if (!tamperedRejected) throw new Error("AES-256-GCM failed to reject tampered ciphertext");
    
    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log("[DR Crypto Self-Test] Encryption, decryption, and tamper rejection PASSED.");
  }).catch((err) => {
    console.error("[DR Crypto Self-Test FAILED]", err);
    process.exit(1);
  });
'
record_pass "Disaster Recovery Authenticated Cryptography Integrity"

# ------------------------------------------------------------------------------
# Gate 8: Container Hardening & Runtime Config Policy
# ------------------------------------------------------------------------------
echo ""
echo ">> Running Gate 8: Container Hardening & Runtime Config Policy..."
node -e '
  const fs = require("fs");
  const dockerfile = fs.readFileSync("Dockerfile", "utf8");
  if (!dockerfile.includes("USER node")) throw new Error("Dockerfile must specify USER node");
  if (!dockerfile.includes("/api/health/live")) throw new Error("Dockerfile HEALTHCHECK must target /api/health/live");
  if (!dockerfile.includes("rm -rf /usr/local/lib/node_modules/npm")) {
    throw new Error("Dockerfile must remove package managers from runtime image to eliminate CVEs");
  }

  const envEx = fs.readFileSync(".env.example", "utf8");
  const requiredVars = [
    "AZURE_CLIENT_ID",
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_SECRET",
    "DATABASE_URL",
    "SESSION_SECRET",
    "ALERT_WEBHOOK_URL",
    "METRICS_SCRAPE_TOKEN",
    "BACKUP_ENCRYPTION_KEY",
  ];
  for (const v of requiredVars) {
    if (!envEx.includes(v + "=")) throw new Error("Missing required variable in .env.example: " + v);
  }
  console.log("[Container & Config Policy] Hardened Dockerfile and .env.example verified.");
'
record_pass "Container Hardening & Runtime Configuration Verification"

echo ""
echo "======================================================================"
echo " ALL PRODUCTION RELEASE QUALITY GATES PASSED (${GATES_PASSED}/${TOTAL_GATES})"
echo " Release Candidate is Certified Production Ready for Azure Container Apps"
echo "======================================================================"
