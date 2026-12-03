#!/usr/bin/env bash
# Regression for the mock payment gateway guard.
# Usage: ./scripts/test_payout_gateway.sh
#   SECRET (required, same value as INGEST_WEBHOOK_SECRET)
#   MOCK_GATEWAY_URL (default http://localhost:5678/webhook/mock-gateway/payouts)
set -euo pipefail

: "${SECRET:?Set SECRET to the gateway webhook secret}"
AUTH_HEADER="X-Webhook-Secret: $SECRET"

URL="${MOCK_GATEWAY_URL:-http://localhost:5678/webhook/mock-gateway/payouts}"
STATUS_URL="${MOCK_GATEWAY_STATUS_URL:-${URL%/payouts}/payout-status}"
KEY="guard-$(date +%s)-$$"
INV="GUARD-$KEY"
PASS=0
FAIL=0

post() {
  local payload="$1" out code
  out="$(mktemp)"
  code="$(curl -sS -o "$out" -w '%{http_code}' -X POST "$URL" -H "$AUTH_HEADER" -H 'Content-Type: application/json' -d "$payload")"
  BODY="$(cat "$out")"
  rm -f "$out"
  CODE="$code"
}

get() {
  local url="$1" out code
  out="$(mktemp)"
  code="$(curl -sS -o "$out" -w '%{http_code}' -H "$AUTH_HEADER" "$url")"
  BODY="$(cat "$out")"
  rm -f "$out"
  CODE="$code"
}

check() {
  local label="$1" want="$2" needle="$3"
  if [[ "$CODE" == "$want" && "$BODY" == *"$needle"* ]]; then
    echo "  PASS: $label (HTTP $CODE)"; PASS=$((PASS + 1))
  else
    echo "  FAIL: $label (HTTP $CODE, body: $BODY)"; FAIL=$((FAIL + 1))
  fi
}

echo "== Payout gateway guard =="
echo "URL: $URL"
echo "Key: $KEY"
echo

post "{\"idempotency_key\":\"$KEY\",\"invoice_id\":\"$INV\",\"amount\":0}"
check "zero amount rejected" 422 "NON_POSITIVE_AMOUNT"

post "{\"idempotency_key\":\"$KEY\",\"invoice_id\":\"$INV\",\"amount\":-5}"
check "negative amount rejected" 422 "NON_POSITIVE_AMOUNT"

post "{\"invoice_id\":\"$INV\",\"amount\":10}"
check "missing idempotency key rejected" 422 "MISSING_IDEMPOTENCY_KEY"

post "{\"idempotency_key\":\"$KEY\",\"invoice_id\":\"$INV\",\"amount\":12.34}"
check "valid payout settles" 200 "SETTLED"
TXN="$(printf '%s' "$BODY" | python3 -c 'import sys,json;print(json.load(sys.stdin)["transaction_id"])')"

post "{\"idempotency_key\":\"$KEY\",\"invoice_id\":\"$INV\",\"amount\":12.34}"
check "same key + same amount replays" 200 "idempotent_replay\":true"
if printf '%s' "$BODY" | grep -q "$TXN"; then
  echo "  PASS: replay returned the original transaction ($TXN)"; PASS=$((PASS + 1))
else
  echo "  FAIL: replay did not return the original transaction"; FAIL=$((FAIL + 1))
fi

post "{\"idempotency_key\":\"$KEY\",\"invoice_id\":\"$INV\",\"amount\":99.99}"
check "same key + different amount conflicts" 409 "payout_conflict"

get "$STATUS_URL?idempotency_key=$KEY"
check "status lookup recovers settled payout" 200 "$TXN"

get "$STATUS_URL?idempotency_key=$KEY-missing"
check "status lookup reports unknown key" 404 "NOT_FOUND"

echo
if (( FAIL > 0 )); then echo "$FAIL check(s) failed"; exit 1; fi
echo "All payout gateway checks passed ($PASS)."
