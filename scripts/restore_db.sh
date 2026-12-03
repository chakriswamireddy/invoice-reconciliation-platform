#!/usr/bin/env bash
# Restore-drill helper: restore a logical backup into a scratch database and
# assert the core tables are readable. The live finance_ops database is never touched.
# Usage: ./scripts/restore_db.sh backups/finance_ops_YYYYMMDDTHHMMSSZ.dump
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -f "$ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env"
  set +a
fi

FILE="${1:?usage: $0 <backup.dump>}"
if [[ ! -s "$FILE" ]]; then
  echo "ERROR: backup not found or empty: $FILE" >&2
  exit 1
fi

RESTORE_DB="${RESTORE_DB:-finance_ops_restore}"
COMPOSE=(docker compose -f "$ROOT/docker-compose.yml")

"${COMPOSE[@]}" exec -T postgres psql -U "${POSTGRES_USER:?}" -d postgres \
  -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS ${RESTORE_DB};"
"${COMPOSE[@]}" exec -T postgres createdb -U "${POSTGRES_USER}" "$RESTORE_DB"
"${COMPOSE[@]}" exec -T postgres pg_restore -U "${POSTGRES_USER}" -d "$RESTORE_DB" \
  --no-owner --no-privileges < "$FILE"

echo "Restored into $RESTORE_DB. Verifying row counts..."
"${COMPOSE[@]}" exec -T postgres psql -U "${POSTGRES_USER}" -d "$RESTORE_DB" -v ON_ERROR_STOP=1 -c "
SELECT 'purchase_orders' AS table_name, count(*) FROM purchase_orders
UNION ALL SELECT 'invoices', count(*) FROM invoices
UNION ALL SELECT 'invoice_audit_log', count(*) FROM invoice_audit_log
UNION ALL SELECT 'mock_payments', count(*) FROM mock_payments
UNION ALL SELECT 'invoice_review_actions', count(*) FROM invoice_review_actions
UNION ALL SELECT 'payout_attempts', count(*) FROM payout_attempts;
"
echo "Restore drill OK. Drop the scratch database with:"
echo "  docker compose exec -T postgres dropdb -U \$POSTGRES_USER $RESTORE_DB"
