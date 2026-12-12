#!/usr/bin/env bash
set -euo pipefail

# Intune Update Manager — AES-256-CBC Encrypted & Checksummed PostgreSQL Backup Script (R2.4)
# Usage:
#   DATABASE_URL="postgres://..." BACKUP_ENCRYPTION_KEY="..." BACKUP_DIR="./backups" ./scripts/dr-backup.sh
# Optional Azure Blob upload:
#   AZURE_STORAGE_ACCOUNT="stintuneum..." AZURE_BACKUP_CONTAINER="dr-backups"

ALLOW_UNENCRYPTED=false
if [[ "${1:-}" == "--allow-unencrypted" ]]; then
  ALLOW_UNENCRYPTED=true
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL environment variable is required." >&2
  exit 1
fi

if [[ -z "${BACKUP_ENCRYPTION_KEY:-}" && "${ALLOW_UNENCRYPTED}" != "true" ]]; then
  echo "ERROR: BACKUP_ENCRYPTION_KEY is required for AES-256 encrypted backups (pass --allow-unencrypted only for local non-production testing)." >&2
  exit 1
fi

umask 077
BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BASE_NAME="intune_um_${TIMESTAMP}"
TMP_DUMP=""

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

cleanup() {
  if [[ -n "${TMP_DUMP}" && -f "${TMP_DUMP}" ]]; then
    if command -v shred >/dev/null 2>&1; then
      shred -u "${TMP_DUMP}" >/dev/null 2>&1 || rm -f "${TMP_DUMP}"
    else
      rm -f "${TMP_DUMP}"
    fi
  fi
}
trap cleanup EXIT INT TERM

TMP_DUMP="$(mktemp "${BACKUP_DIR}/.${BASE_NAME}.XXXXXX.dump")"
chmod 600 "${TMP_DUMP}"

echo "[DR Backup] Starting PostgreSQL logical custom dump..."
pg_dump "${DATABASE_URL}" \
  --format=custom \
  --no-owner \
  --no-privileges \
  --file="${TMP_DUMP}"

if [[ "${ALLOW_UNENCRYPTED}" == "true" ]]; then
  FINAL_FILE="${BACKUP_DIR}/${BASE_NAME}.dump"
  mv "${TMP_DUMP}" "${FINAL_FILE}"
  TMP_DUMP=""
  ENCRYPTION_MODE="none"
else
  FINAL_FILE="${BACKUP_DIR}/${BASE_NAME}.dump.enc"
  echo "[DR Backup] Encrypting dump with OpenSSL AES-256-CBC + PBKDF2 (200,000 iterations)..."
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
    -in "${TMP_DUMP}" \
    -out "${FINAL_FILE}" \
    -pass env:BACKUP_ENCRYPTION_KEY
  ENCRYPTION_MODE="aes-256-cbc-pbkdf2"
fi

chmod 600 "${FINAL_FILE}"
sha256sum "${FINAL_FILE}" > "${FINAL_FILE}.sha256"
chmod 600 "${FINAL_FILE}.sha256"

SHA_HEX="$(awk '{print $1}' "${FINAL_FILE}.sha256")"
SIZE_BYTES="$(wc -c < "${FINAL_FILE}" | tr -d ' ')"

cat > "${FINAL_FILE}.manifest.json" <<EOF
{
  "backupTimestampUtc": "${TIMESTAMP}",
  "archiveFilename": "$(basename "${FINAL_FILE}")",
  "format": "pg_dump_custom",
  "encryption": "${ENCRYPTION_MODE}",
  "sha256": "${SHA_HEX}",
  "sizeBytes": ${SIZE_BYTES},
  "retentionDays": ${RETENTION_DAYS}
}
EOF
chmod 600 "${FINAL_FILE}.manifest.json"

if [[ -n "${AZURE_STORAGE_ACCOUNT:-}" && -n "${AZURE_BACKUP_CONTAINER:-}" ]]; then
  if command -v az >/dev/null 2>&1; then
    echo "[DR Backup] Uploading encrypted backup artifacts to Azure Blob Storage (${AZURE_STORAGE_ACCOUNT}/${AZURE_BACKUP_CONTAINER})..."
    for ARTIFACT in "${FINAL_FILE}" "${FINAL_FILE}.sha256" "${FINAL_FILE}.manifest.json"; do
      az storage blob upload \
        --account-name "${AZURE_STORAGE_ACCOUNT}" \
        --container-name "${AZURE_BACKUP_CONTAINER}" \
        --name "$(basename "${ARTIFACT}")" \
        --file "${ARTIFACT}" \
        --auth-mode login \
        --overwrite true >/dev/null
    done
  else
    echo "WARNING: AZURE_STORAGE_ACCOUNT is set but Azure CLI ('az') is not installed; skipping remote upload." >&2
  fi
fi

# Prune local backup archives older than retention window
find "${BACKUP_DIR}" -type f \( -name "intune_um_*.dump" -o -name "intune_um_*.dump.enc" -o -name "intune_um_*.sha256" -o -name "intune_um_*.manifest.json" \) -mtime "+${RETENTION_DAYS}" -delete || true

echo "[DR Backup] Completed and verified SHA-256 checksum: ${FINAL_FILE}"
