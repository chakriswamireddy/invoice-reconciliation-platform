#!/usr/bin/env bash
# Local health/observability probe for the reconciliation stack.
# Exit code is non-zero when a core dependency is unhealthy.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -f "$ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env"
  set +a
fi

COMPOSE=(docker compose -f "$ROOT/docker-compose.yml")
FAILED=0

check() {
  local label="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    echo "PASS  $label"
  else
    echo "FAIL  $label"
    FAILED=1
  fi
}

check "postgres finance_ops" "${COMPOSE[@]}" exec -T postgres \
  pg_isready -U "${POSTGRES_USER:?}" -d finance_ops
check "redis" "${COMPOSE[@]}" exec -T redis \
  redis-cli -a "${REDIS_PASSWORD:?}" --no-auth-warning ping
check "ocr" curl -fsS http://127.0.0.1:8090/health
check "n8n" curl -fsS http://127.0.0.1:5678/healthz
check "console" curl -fsS "http://127.0.0.1:${CONSOLE_PORT:-3210}/api/health"

echo
echo "Operational counters:"
"${COMPOSE[@]}" exec -T postgres psql -U "${POSTGRES_USER}" -d finance_ops -Atc "
SELECT 'flagged_invoices=' || count(*) FROM invoices WHERE current_state = 'flagged'
UNION ALL
SELECT 'stale_flagged_over_24h=' || count(*) FROM invoices
  WHERE current_state = 'flagged' AND updated_at < NOW() - INTERVAL '24 hours'
UNION ALL
SELECT 'failed_last_hour=' || count(*) FROM invoice_audit_log
  WHERE state = 'failed' AND created_at > NOW() - INTERVAL '1 hour'
UNION ALL
SELECT 'paid_total=' || count(*) FROM mock_payments
UNION ALL
SELECT 'last_audit_at=' || COALESCE(max(created_at)::text, 'none') FROM invoice_audit_log;
"

if (( FAILED != 0 )); then
  echo
  echo "One or more core dependencies are unhealthy." >&2
  exit 1
fi
