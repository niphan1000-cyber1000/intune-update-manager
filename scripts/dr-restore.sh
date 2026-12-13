#!/usr/bin/env bash
set -euo pipefail

# Intune Update Manager — Encrypted PostgreSQL Disaster Recovery Restore Script (R2.4)
# Usage:
#   DATABASE_URL="postgres://..." BACKUP_ENCRYPTION_KEY="..." ./scripts/dr-restore.sh ./backups/intune_um_<TS>.dump.enc

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL environment variable is required." >&2
  exit 1
fi

BACKUP_FILE="${1:-}"
if [[ -z "${BACKUP_FILE}" || ! -f "${BACKUP_FILE}" ]]; then
  echo "ERROR: Provide a valid PostgreSQL .dump or .dump.enc backup file path as argument 1." >&2
  exit 1
fi

CHECKSUM_FILE="${BACKUP_FILE}.sha256"
if [[ -f "${CHECKSUM_FILE}" ]]; then
  echo "[DR Restore] Verifying backup integrity via ${CHECKSUM_FILE}..."
  (cd "$(dirname "${BACKUP_FILE}")" && sha256sum -c "$(basename "${CHECKSUM_FILE}")")
else
  echo "ERROR: Missing .sha256 integrity file alongside ${BACKUP_FILE}; refusing unverified restore." >&2
  exit 1
fi

umask 077
TMP_DECRYPTED=""
cleanup() {
  if [[ -n "${TMP_DECRYPTED}" && -f "${TMP_DECRYPTED}" ]]; then
    if command -v shred >/dev/null 2>&1; then
      shred -u "${TMP_DECRYPTED}" >/dev/null 2>&1 || rm -f "${TMP_DECRYPTED}"
    else
      rm -f "${TMP_DECRYPTED}"
    fi
  fi
}
trap cleanup EXIT INT TERM

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RESTORE_SOURCE="${BACKUP_FILE}"
if [[ "${BACKUP_FILE}" == *.enc ]]; then
  if [[ -z "${BACKUP_ENCRYPTION_KEY:-}" ]]; then
    echo "ERROR: BACKUP_ENCRYPTION_KEY is required to decrypt ${BACKUP_FILE}." >&2
    exit 1
  fi
  TMP_DECRYPTED="$(mktemp "/tmp/intune_um_restore.XXXXXX.dump")"
  chmod 600 "${TMP_DECRYPTED}"
  if node -e 'import(process.argv[1]).then(m => process.exit(m.isAesGcmArchive(process.argv[2]) ? 0 : 1))' "${SCRIPT_DIR}/dr-crypto.mjs" "${BACKUP_FILE}"; then
    echo "[DR Restore] Decrypting & verifying AES-256-GCM authenticated archive..."
    node "${SCRIPT_DIR}/dr-crypto.mjs" decrypt "${BACKUP_FILE}" "${TMP_DECRYPTED}"
  else
    echo "[DR Restore] Decrypting legacy AES-256-CBC archive to ephemeral file..."
    openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
      -in "${BACKUP_FILE}" \
      -out "${TMP_DECRYPTED}" \
      -pass env:BACKUP_ENCRYPTION_KEY
  fi
  RESTORE_SOURCE="${TMP_DECRYPTED}"
fi

echo "[DR Restore] Restoring database from verified archive..."
pg_restore \
  --dbname="${DATABASE_URL}" \
  --clean \
  --if-exists \
  --no-owner \
  --no-privileges \
  --single-transaction \
  "${RESTORE_SOURCE}"

echo "[DR Restore] Ensuring versioned schema migrations are applied and verified..."
npm run db:migrate
npm run db:migrate:status

echo "[DR Restore] Recovery restore complete. Verify /api/health/ready and ./scripts/dr-verify.sh before opening traffic."
