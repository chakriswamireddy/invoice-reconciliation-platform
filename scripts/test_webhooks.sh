#!/usr/bin/env bash
# Phase 6 test suite for the invoice reconciliation pipeline.
#
# Usage:
#   WEBHOOK="https://<tunnel>/webhook/invoices/ingest" \
#   SECRET="<ingest header secret>" \
#   ./scripts/test_webhooks.sh
#
# Optional env:
#   HEADER_NAME   Header used by the n8n Header Auth credential (default: X-Webhook-Secret)
#   RUN_ID        Suffix for invoice IDs so the suite can be re-run safely (default: none)
#   SKIP_SQL=1    Skip database assertions (useful before OpenAI/Slack credentials exist)
#   WAIT_TIMEOUT  Seconds to wait for async state transitions (default: 120)
#
# Notes:
#   - .env is loaded automatically when present; SECRET falls back to INGEST_WEBHOOK_SECRET.
#   - The webhook acknowledges with 202 before LLM/HITL work, so tests 1/3/4 only assert
#     acceptance here; final states are asserted from invoice_audit_log when SQL is enabled.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -f "$ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env"
  set +a
fi

WEBHOOK="${WEBHOOK:-http://localhost:5678/webhook/invoices/ingest}"
SECRET="${SECRET:-${INGEST_WEBHOOK_SECRET:-}}"
HEADER_NAME="${HEADER_NAME:-X-Webhook-Secret}"
RUN_ID="${RUN_ID:-}"
SUFFIX="${RUN_ID:+-$RUN_ID}"
SKIP_SQL="${SKIP_SQL:-0}"
WAIT_TIMEOUT="${WAIT_TIMEOUT:-120}"

if [[ -z "$SECRET" ]]; then
  echo "ERROR: set SECRET or INGEST_WEBHOOK_SECRET (e.g. in .env)" >&2
  exit 1
fi

PASS=0
FAIL=0
POST_STATUS=""
POST_BODY=""

ok() { echo "  PASS: $*"; PASS=$((PASS + 1)); }
bad() { echo "  FAIL: $*"; FAIL=$((FAIL + 1)); }

post() {
  local payload="$1" out
  out="$(mktemp)"
  POST_STATUS="$(curl -sS -o "$out" -w '%{http_code}' -X POST "$WEBHOOK" \
    -H 'Content-Type: application/json' \
    -H "$HEADER_NAME: $SECRET" \
    -d "$payload")"
  POST_BODY="$(cat "$out")"
  rm -f "$out"
}

expect() {
  local label="$1" want_status="$2" want_body="$3"
  if [[ "$POST_STATUS" == "$want_status" && "$POST_BODY" == *"$want_body"* ]]; then
    ok "$label (HTTP $POST_STATUS)"
  else
    bad "$label (HTTP $POST_STATUS, body: $POST_BODY)"
  fi
}

sql() {
  docker compose -f "$ROOT/docker-compose.yml" exec -T postgres \
    psql -U "${POSTGRES_USER:?POSTGRES_USER missing}" -d finance_ops -Atqc "$1"
}

wait_for_state() {
  local invoice="$1" state="$2" deadline=$((SECONDS + WAIT_TIMEOUT)) count
  while ((SECONDS < deadline)); do
    count="$(sql "SELECT count(*) FROM invoice_audit_log WHERE invoice_id = '$invoice' AND state = '$state';" 2>/dev/null || echo 0)"
    [[ "$count" != "0" ]] && return 0
    sleep 3
  done
  return 1
}

INV1="INV-9001${SUFFIX}"
INV3="INV-9002${SUFFIX}"
INV4="INV-9003${SUFFIX}"

echo "== Invoice reconciliation test suite =="
echo "Webhook: $WEBHOOK"
echo "Header:  $HEADER_NAME"
echo "Invoices: $INV1, $INV3, $INV4"
echo

echo "-- Test 1: exact match (expect 202 accepted, then matched -> paid) --"
post "{
  \"vendor_id\": \"VEND-01\",
  \"invoice_id\": \"$INV1\",
  \"raw_text\": \"INVOICE $INV1 | PO: PO-2026-1001 | Vendor: VEND-01 | Item: Cloud Hosting | Qty: 1 | Unit Price: 2500.00 | Tax: 18% | Total: 2500.00\"
}"
expect "exact match accepted" 202 "accepted"

if [[ "$SKIP_SQL" == "0" ]]; then
  if wait_for_state "$INV1" "paid"; then
    ok "INV-9001 reached paid"
  else
    bad "INV-9001 did not reach paid within ${WAIT_TIMEOUT}s (credentials/OpenAI/Slack configured?)"
  fi
  ROWS_BEFORE="$(sql "SELECT count(*) FROM invoice_audit_log WHERE invoice_id = '$INV1';")"
else
  ROWS_BEFORE=""
fi

echo
echo "-- Test 2: duplicate replay (expect 200 ignored, no new audit rows) --"
post "{
  \"vendor_id\": \"VEND-01\",
  \"invoice_id\": \"$INV1\",
  \"raw_text\": \"Duplicate replay\"
}"
expect "duplicate replay ignored" 200 "ignored"

if [[ "$SKIP_SQL" == "0" ]]; then
  sleep 3
  ROWS_AFTER="$(sql "SELECT count(*) FROM invoice_audit_log WHERE invoice_id = '$INV1';")"
  if [[ "$ROWS_AFTER" == "$ROWS_BEFORE" ]]; then
    ok "duplicate produced no new audit rows ($ROWS_AFTER)"
  else
    bad "duplicate added audit rows: $ROWS_BEFORE -> $ROWS_AFTER"
  fi
fi

echo
echo "-- Test 3: amount mismatch (expect 202 accepted, then flagged) --"
post "{
  \"vendor_id\": \"VEND-03\",
  \"invoice_id\": \"$INV3\",
  \"raw_text\": \"INVOICE $INV3 | PO: PO-2026-1003 | Vendor: VEND-03 | Item: Switches | Qty: 2 | Unit Price: 475.00 | Tax: 12% | Total: 950.00\"
}"
expect "amount mismatch accepted" 202 "accepted"

if [[ "$SKIP_SQL" == "0" ]]; then
  if wait_for_state "$INV3" "flagged"; then
    ok "INV-9002 flagged for HITL"
  else
    bad "INV-9002 did not reach flagged within ${WAIT_TIMEOUT}s"
  fi
fi

echo
echo "-- Test 4: high value > \$10,000 (expect 202 accepted, then flagged) --"
post "{
  \"vendor_id\": \"VEND-02\",
  \"invoice_id\": \"$INV4\",
  \"raw_text\": \"INVOICE $INV4 | PO: PO-2026-1002 | Vendor: VEND-02 | Item: Freight | Qty: 1 | Unit Price: 14500.00 | Tax: 5% | Total: 14500.00\"
}"
expect "high value accepted" 202 "accepted"

if [[ "$SKIP_SQL" == "0" ]]; then
  if wait_for_state "$INV4" "flagged"; then
    ok "INV-9003 flagged for HITL"
  else
    bad "INV-9003 did not reach flagged within ${WAIT_TIMEOUT}s"
  fi

  echo
  echo "-- Audit ledger assertions --"
  echo "State sequences:"
  sql "SELECT invoice_id, string_agg(state, ' -> ' ORDER BY audit_id) FROM invoice_audit_log WHERE invoice_id IN ('$INV1', '$INV3', '$INV4') GROUP BY invoice_id ORDER BY invoice_id;"

  SEQ1="$(sql "SELECT string_agg(state, ',' ORDER BY audit_id) FROM invoice_audit_log WHERE invoice_id = '$INV1';")"
  if [[ "$SEQ1" == "received,matched,paid" ]]; then
    ok "INV-9001 sequence is received,matched,paid"
  else
    bad "INV-9001 sequence is '$SEQ1'"
  fi

  SEQ3="$(sql "SELECT string_agg(state, ',' ORDER BY audit_id) FROM invoice_audit_log WHERE invoice_id = '$INV3';")"
  if [[ "$SEQ3" == "received,flagged" ]]; then
    ok "INV-9002 sequence is received,flagged"
  else
    bad "INV-9002 sequence is '$SEQ3'"
  fi

  SEQ4="$(sql "SELECT string_agg(state, ',' ORDER BY audit_id) FROM invoice_audit_log WHERE invoice_id = '$INV4';")"
  if [[ "$SEQ4" == "received,flagged" ]]; then
    ok "INV-9003 sequence is received,flagged"
  else
    bad "INV-9003 sequence is '$SEQ4'"
  fi

  echo "Immutability checks (must be denied for worker role):"
  for op in "UPDATE invoice_audit_log SET state = 'tampered' WHERE invoice_id = '$INV1';" \
            "DELETE FROM invoice_audit_log WHERE invoice_id = '$INV1';"; do
    OUT="$(docker compose -f "$ROOT/docker-compose.yml" exec -T postgres \
      psql -U "${POSTGRES_USER:?}" -d finance_ops -v ON_ERROR_STOP=0 \
      -c "SET ROLE n8n_finance_worker; $op" 2>&1 || true)"
    if [[ "$OUT" == *"permission denied"* ]]; then
      ok "worker blocked: ${op%% *}"
    else
      bad "worker was not blocked from: $op"
    fi
  done
fi

echo
echo "== Result: $PASS passed, $FAIL failed =="
if [[ "$FAIL" -gt 0 ]]; then
  exit 1
fi
echo "Next: approve one Slack card and decline another, then re-run the SQL assertions."
