#!/usr/bin/env bash
# Logical backup of the finance_ops database.
# Usage: ./scripts/backup_db.sh
# Env: KEEP_DAYS (default 14), BACKUP_DIR (default ./backups)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -f "$ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env"
  set +a
fi

BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$BACKUP_DIR/finance_ops_${STAMP}.dump"

mkdir -p "$BACKUP_DIR"

docker compose -f "$ROOT/docker-compose.yml" exec -T postgres \
  pg_dump -U "${POSTGRES_USER:?POSTGRES_USER missing}" -d finance_ops -Fc > "$OUT"

if [[ ! -s "$OUT" ]]; then
  echo "ERROR: backup is empty: $OUT" >&2
  exit 1
fi

echo "Wrote $OUT ($(du -h "$OUT" | cut -f1))"

if [[ "$KEEP_DAYS" =~ ^[0-9]+$ ]] && (( KEEP_DAYS > 0 )); then
  find "$BACKUP_DIR" -maxdepth 1 -name 'finance_ops_*.dump' -mtime "+$KEEP_DAYS" -print -delete
fi
