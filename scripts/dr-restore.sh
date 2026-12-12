#!/usr/bin/env bash
set -euo pipefail

# Intune Update Manager — PostgreSQL Disaster Recovery Restore Script
# Usage: DATABASE_URL="postgres://..." ./scripts/dr-restore.sh ./backups/intune_um_20261211T000000Z.dump

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL environment variable is required." >&2
  exit 1
fi

DUMP_FILE="${1:-}"
if [[ -z "${DUMP_FILE}" || ! -f "${DUMP_FILE}" ]]; then
  echo "ERROR: Provide a valid PostgreSQL .dump backup file path as argument 1." >&2
  exit 1
fi

CHECKSUM_FILE="${DUMP_FILE}.sha256"
if [[ -f "${CHECKSUM_FILE}" ]]; then
  echo "[DR Restore] Verifying backup integrity via ${CHECKSUM_FILE}..."
  sha256sum -c "${CHECKSUM_FILE}"
else
  echo "WARNING: No .sha256 checksum file found alongside ${DUMP_FILE}; proceeding cautiously." >&2
fi

echo "[DR Restore] Restoring database from ${DUMP_FILE}..."
pg_restore \
  --dbname="${DATABASE_URL}" \
  --clean \
  --if-exists \
  --no-owner \
  --no-privileges \
  --single-transaction \
  "${DUMP_FILE}"

echo "[DR Restore] Ensuring latest schema migrations are applied..."
npm run db:migrate

echo "[DR Restore] Recovery restore complete. Verify /api/health/ready before opening traffic."
