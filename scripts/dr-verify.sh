#!/usr/bin/env bash
set -euo pipefail

# Intune Update Manager — End-to-End Disaster Recovery Restore Verification Drill (R2.5)
# Usage:
#   DR_TARGET_DATABASE_URL="postgres://..." BACKUP_ENCRYPTION_KEY="..." ./scripts/dr-verify.sh ./backups/intune_um_<TS>.dump.enc

BACKUP_FILE="${1:-}"
if [[ -z "${BACKUP_FILE}" || ! -f "${BACKUP_FILE}" ]]; then
  echo "ERROR: Provide a valid PostgreSQL backup file (.dump.enc or .dump) as argument 1." >&2
  exit 1
fi

if [[ -z "${DR_TARGET_DATABASE_URL:-}" ]]; then
  echo "ERROR: DR_TARGET_DATABASE_URL is required (must point to an isolated recovery validation database)." >&2
  exit 1
fi

if [[ -n "${DATABASE_URL:-}" && "${DR_TARGET_DATABASE_URL}" == "${DATABASE_URL}" && "${2:-}" != "--confirm-target" ]]; then
  echo "ERROR: Refusing to run destructive DR restore drill directly against primary DATABASE_URL without --confirm-target." >&2
  exit 1
fi

START_EPOCH="$(date +%s)"
echo "[DR Verify] Starting isolated restore drill..."

DATABASE_URL="${DR_TARGET_DATABASE_URL}" "$(dirname "$0")/dr-restore.sh" "${BACKUP_FILE}"

END_EPOCH="$(date +%s)"
ELAPSED_SEC="$((END_EPOCH - START_EPOCH))"

echo "[DR Verify] Restore finished in ${ELAPSED_SEC}s. Running integrity & RPO/RTO verification..."
DATABASE_URL="${DR_TARGET_DATABASE_URL}" npx tsx server/db/drVerify.ts \
  --restore-seconds="${ELAPSED_SEC}" \
  --max-rto-seconds="${DR_MAX_RTO_SECONDS:-1800}" \
  --max-rpo-minutes="${DR_MAX_RPO_MINUTES:-15}"

echo "[DR Verify] Disaster Recovery restore drill PASSED (RTO=${ELAPSED_SEC}s)."
