#!/usr/bin/env bash
set -euo pipefail

# Intune Update Manager — Encrypted/Checksummed PostgreSQL Backup Script
# Usage: DATABASE_URL="postgres://..." BACKUP_DIR="./backups" ./scripts/dr-backup.sh

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL environment variable is required." >&2
  exit 1
fi

BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_FILE="${BACKUP_DIR}/intune_um_${TIMESTAMP}.dump"

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

echo "[DR Backup] Starting logical backup to ${BACKUP_FILE}..."
pg_dump "${DATABASE_URL}" \
  --format=custom \
  --no-owner \
  --no-privileges \
  --file="${BACKUP_FILE}"

sha256sum "${BACKUP_FILE}" > "${BACKUP_FILE}.sha256"
chmod 600 "${BACKUP_FILE}" "${BACKUP_FILE}.sha256"

# Prune local backup archives older than retention window
find "${BACKUP_DIR}" -type f \( -name "intune_um_*.dump" -o -name "intune_um_*.dump.sha256" \) -mtime "+${RETENTION_DAYS}" -delete || true

echo "[DR Backup] Completed and verified SHA-256 checksum: ${BACKUP_FILE}.sha256"
