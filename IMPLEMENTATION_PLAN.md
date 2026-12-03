# Regenerated Implementation Plan — Autonomous Invoice Reconciliation & Audit Pipeline

> Source: `readme.md`. This version keeps the original architecture (n8n as orchestrator/backend, PostgreSQL as system of record + immutable ledger, Redis for fast idempotency, Slack for HITL) but fixes correctness gaps, orders the work into executable phases, and adds acceptance criteria per phase.

## Status (as implemented)

| Phase | State | Notes |
|---|---|---|
| 0 — Scaffolding | Done | `db/`, `workflows/`, `scripts/`, `.gitignore` in place. |
| 1 — Infrastructure | Done | Compose stack runs `postgres:17-alpine`, `redis:7-alpine`, `n8n:2.49.9`, the review `console`, `fixtures`, and the local Tesseract `ocr` sidecar; ports bound to `127.0.0.1`; `.env` generated. |
| 2 — Database | Done | Schema, seed (3 POs), grants, mock gateway table. Verified worker INSERT works and UPDATE/DELETE on `invoice_audit_log` fail with `permission denied`. |
| 3 — Supporting workflows | Done | `01_audit_logger.json`, `02_mock_gateway.json`, plus the bench and correction-settlement sub-workflows; all six import cleanly into n8n 2.49.9. |
| 4 — Main pipeline | Done | `03_main_reconciliation.json` (41 nodes) now converges auto and HITL payouts through `Payout Gate`, and routes images/text-less PDFs through local OCR; imported/published and wired to the audit sub-workflow. |
| 5 — Error handling | Done | `04_error_handler.json`, imported and set as the main workflow's error workflow. |
| 6 — Verification | Partial | Local run passes 13/13; real signed Slack interaction verified (approve → `approved` with `responder.id`, then `paid`). Malformed-PDF failure reproduced and kept as a sad-path fixture. Extraction benchmark: **PDF 15/15 exact (100%, mean confidence 0.990); photos 15/15 exact (100%, mean confidence 0.990); 30/30 overall**. Payout gate 7/7 offline cases; gateway guard returns 422/409/replay as designed. Both payout paths re-verified after the gate: auto $2,500 and HITL-approved $14,500 each settled exactly once. Photo path re-verified through the main workflow: `INV-OCR-MAIN-TEST-1` (PNG) extracted, reconciled, and paid $2,500 (`txn_7ba3a031962183a7`); a scanned/image-only PDF exercised the same OCR fallback successfully. |
| 7 — Hardening | Partial | Images pinned; Slack `retryOnFail` (3×) and HITL send-failure branch added. DB guard constraints + `invoice_review_actions` applied (`db/04_payout_guard.sql`). Ingest now has payload-size/required-field validation plus a Redis per-IP rate limit; `scripts/backup_db.sh` + `scripts/restore_db.sh` provide a tested restore drill; `scripts/healthcheck.sh` reports dependency health and operational counters. Remaining: TLS/stable domain, secrets vault/rotation, PITR, metrics/alerting. |
| 8 — Flagship upgrades | Partial | #1 payout gate **done**; #2 extraction fix + local OCR + measured benchmark **done** (PDF and photo 15/15); #3 safe retries **mostly done** (durable idempotency, payout attempts + status recovery, stale-HITL sweeper, reject policy, ingest limits); #4 React review console + correction settlement **done** (Dockerized, end-to-end verified). See “Phase 8”. |

### Current user-side blockers

1. **Public tunnel** — a quick tunnel is running and `.env` `WEBHOOK_URL` points at `https://usa-interval-marathon-beans.trycloudflare.com/`; external ingest and real Slack button clicks were verified end-to-end. Quick tunnels are ephemeral: if `cloudflared` dies, the URL changes and the Slack Interactivity Request URL must be re-applied.
2. **Slack interactivity URL** — the Signing Secret is installed and the signed interaction path was verified end-to-end (responder id/name/email captured); the app's Interactivity Request URL is set to `<current WEBHOOK_URL>webhook-waiting-slack`. Programmatic resume via a hand-built `/webhook-waiting/...` URL does **not** advance a `sendAndWait` node (it hits `send-and-wait-no-action-required`); use a real Slack click for approval tests.
3. **Open decisions** — LLM provider/model, Slack vs Teams, confidence threshold and auto-approve limit. Redis locking (atomic `INCR` + TTL), reject/resubmit policy (new invoice ID required), and photo OCR (local Tesseract sidecar) are resolved; a managed OCR/vision provider remains an optional upgrade.
4. **Timeout expiry** — Slack `limitWaitTime` expiry resumes by skipping the node silently (no audit row). This is now handled by `Scheduled: Stale HITL Sweeper` (`workflows/07_stale_hitl_sweeper.json`), which marks flagged invoices older than 24h as `failed`; the main workflow also re-checks `current_state='flagged'` before paying a late approval.

## 0. Goals & Non-Goals

**Goals**
- Ingest invoices via authenticated webhook with idempotent, exactly-once processing.
- Extract structured invoice fields with an LLM + strict JSON schema.
- Reconcile against Purchase Orders and a mock payment gateway.
- Auto-pay clean matches; route discrepancies / low confidence / high value to human approval.
- Persist an append-only, tamper-resistant audit trail of every state transition.

**Non-Goals (v1)**
- Real payment provider, managed OCR/vision vendor (local Tesseract covers the demo), multi-tenant auth, UI beyond the review console and Slack cards.

---

## 1. Corrections Applied to the Original Plan

These are the concrete defects found during review. They are folded into the phases below.

| # | Issue in original | Fix |
|---|---|---|
| 1 | Redis "Get" then "Set" is check-then-act and racy. n8n's built-in Redis node **does not support `SET ... NX`** (open feature request). | Make **Postgres unique key the authoritative idempotency gate** (`INSERT ... ON CONFLICT DO NOTHING RETURNING`). Keep Redis as a best-effort fast-path cache only. |
| 2 | Slack responder read as `$json.data.user.id` — wrong path. | In-Slack approvals output `data.responder.id` (and `.name/.username/.email`). Require **Capture Who Responded = ON**. |
| 3 | `invoices` snapshot table is defined but **never written**. | Add a `Persist Invoice Snapshot` upsert after extraction; audit sub-workflow updates `current_state`. |
| 4 | Webhook `202` ack happens after LLM extraction → upstream can time out. | Acknowledge `202` immediately after the lock/snapshot is secured; run LLM/HITL async. |
| 5 | Payout has no idempotency → retries can double-pay. | Pass `idempotency_key` to payout; mock gateway dedupes on it. |
| 6 | Error handler uses `execution.id` as `idempotency_key` (wrong semantics). | Carry real `idempotency_key` in `details`; use a synthetic `ERR-<executionId>` key. |
| 7 | `.env.example` `WEBHOOK_URL` is a malformed markdown link. | Use a plain `https://...` value. |
| 8 | Images pinned to `:latest`; Postgres/Redis ports exposed; Redis unauthenticated. | Pin versions; bind to `127.0.0.1`; enable Redis auth; do not publish DB ports in prod. |
| 9 | Audit role password hardcoded in SQL, disconnected from `FINANCE_DB_PASSWORD`. | Keep them in sync (documented), or switch init to a shell script that reads env. |
| 10 | Slack app setup (interactivity, signing secret, scopes) not described. | Add explicit Slack app configuration steps. |
| 11 | No reference to numeric casting; `pg` may return NUMERIC as strings. | Cast with `Number(...)` before comparisons. |
| 12 | No timeouts / retry policy on LLM & HTTP calls. | Enable Retry On Fail + explicit timeouts. |

---

## Phase 0 — Prerequisites & Repo Scaffolding

**Tasks**
- [ ] Verify Docker + Docker Compose v2, `cloudflared`, `curl`, `psql` installed.
- [ ] Create repository structure:
  ```text
  invoice-reconciliation-n8n/
  ├── docker-compose.yml
  ├── .env.example
  ├── .gitignore            # .env, n8n volume exports, *.log
  ├── db/
  │   ├── 01_schema.sql
  │   └── 02_seed.sql
  ├── workflows/
  │   ├── 01_audit_logger.json
  │   ├── 02_mock_gateway.json
  │   ├── 03_main_reconciliation.json
  │   └── 04_error_handler.json
  └── scripts/
      └── test_webhooks.sh
  ```
- [ ] Decide LLM provider (OpenAI / Anthropic / Gemini / Ollama) and Slack vs Teams.

**Acceptance:** Structure exists; provider decision recorded.

---

## Phase 1 — Infrastructure & Local Setup

**Tasks**
- [ ] Write `.env.example` (plain `WEBHOOK_URL`, no markdown):
  ```env
  N8N_ENCRYPTION_KEY=<32+ char random hex>
  N8N_HOST=localhost
  N8N_PORT=5678
  N8N_PROTOCOL=http
  WEBHOOK_URL=https://<your-tunnel>.trycloudflare.com/

  EXECUTIONS_DATA_SAVE_ON_SUCCESS=all
  EXECUTIONS_DATA_SAVE_ON_ERROR=all
  EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS=true

  POSTGRES_USER=n8n_admin
  POSTGRES_PASSWORD=<strong>
  POSTGRES_DB=n8n
  FINANCE_DB_USER=n8n_finance_worker
  FINANCE_DB_PASSWORD=<strong>   # MUST match the role password in 01_schema.sql

  INGEST_WEBHOOK_SECRET=<random secret>
  ```
- [ ] Write `docker-compose.yml` with pinned versions, e.g. `postgres:17-alpine`, `redis:7-alpine`, `docker.n8n.io/n8nio/n8n:<pinned>`; add `restart: unless-stopped`, healthchecks, named volumes.
- [ ] Security defaults:
  - Bind `postgres` (5432) and `redis` (6379) to `127.0.0.1` only.
  - Redis: `command: redis-server --appendonly yes --requirepass ${REDIS_PASSWORD}`.
  - Do **not** publish DB/Redis ports on a public host.
- [ ] Wire n8n env: `DB_TYPE=postgresdb`, DB host `postgres`, `N8N_ENCRYPTION_KEY`, `WEBHOOK_URL`, execution-save flags, and `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` if nodes read `$env`.
- [ ] `docker compose up -d postgres redis` → confirm healthchecks pass.
- [ ] Start tunnel: `cloudflared tunnel --url http://localhost:5678`, place URL in `WEBHOOK_URL`, then `docker compose up -d n8n`.
- [ ] Browse to `http://localhost:5678` and complete owner setup.

**Acceptance:** All three containers healthy; n8n UI reachable; `$env` / webhook base URL resolves to the tunnel.

---

## Phase 2 — Database Schema, Roles & Immutability

**Tasks**
- [ ] `db/01_schema.sql`:
  - [ ] `CREATE DATABASE finance_ops;` then `\c finance_ops;`
  - [ ] `purchase_orders` (PK `po_number`).
  - [ ] `invoices` snapshot (PK `idempotency_key`; `current_state`, `extracted_payload JSONB`, `updated_at`). Keep non-key columns `NULL`-able until extraction completes, or insert only after extraction.
  - [ ] `invoice_audit_log` (BIGSERIAL PK, `state` CHECK in `received|matched|flagged|approved|rejected|paid|failed`, `actor`, `details JSONB`, `created_at`).
  - [ ] Indexes: `idempotency_key`, `invoice_id`, `created_at DESC`.
  - [ ] Role `n8n_finance_worker` with password matching `FINANCE_DB_PASSWORD`:
    - `GRANT SELECT` on `purchase_orders`
    - `GRANT SELECT, INSERT, UPDATE` on `invoices`
    - `GRANT SELECT, INSERT` **only** on `invoice_audit_log` + sequence usage (no UPDATE/DELETE)
- [ ] `db/02_seed.sql`: insert the three sample POs (VEND-01/02/03).
- [ ] Reset volumes once so init scripts run: `docker compose down -v && docker compose up -d`.
- [ ] Verify immutability:
  ```sql
  SET ROLE n8n_finance_worker;
  DELETE FROM invoice_audit_log;   -- must ERROR: permission denied
  ```

**Acceptance:** `finance_ops` exists with tables + role; worker can insert audit rows but cannot update/delete them; seed POs queryable.

---

## Phase 3 — n8n Credentials & Supporting Workflows

**Tasks**
- [ ] Create credentials in n8n UI:
  - [ ] `Finance Ops DB` → Postgres, host `postgres`, db `finance_ops`, user `n8n_finance_worker`.
  - [ ] `Recon Redis` → host `redis`, port `6379`, password `${REDIS_PASSWORD}`.
  - [ ] LLM provider credential (temperature `0`).
  - [ ] Slack OAuth2 (+ signing secret, see below).
  - [ ] Header Auth credential for `X-Webhook-Secret`.

**Slack app setup (required for in-Slack approvals)**
- [ ] Interactivity ON → Request URL `https://<tunnel>/webhook-waiting-slack`.
- [ ] Add scopes `users:read`, `users:read.email` (to capture responder identity).
- [ ] Paste Signing Secret into the n8n Slack credential.

### 3.1 Workflow 1 — `Sub-Workflow: Audit Logger`
- [ ] Trigger: Execute Workflow Trigger with `idempotency_key`, `invoice_id`, `state`, `actor`, `details`.
- [ ] Postgres `Insert Audit Row` (Execute Query):
  ```sql
  INSERT INTO invoice_audit_log (idempotency_key, invoice_id, state, actor, details)
  VALUES ($1, $2, $3, $4, $5::jsonb)
  RETURNING audit_id, created_at;
  ```
  Params: `{{ [$json.idempotency_key, $json.invoice_id, $json.state, $json.actor, JSON.stringify($json.details || {})] }}`
- [ ] Postgres `Update Snapshot State` (no-op if row absent):
  ```sql
  UPDATE invoices SET current_state = $2, updated_at = NOW()
  WHERE idempotency_key = $1;
  ```
- [ ] Return `audit_id`, `created_at`.

### 3.2 Workflow 2 — `Mock Payment Gateway API`
- [ ] `GET /webhook/mock-gateway/payments` → `{ po_number, already_paid, paid_amount, gateway_status }`.
- [ ] `POST /webhook/mock-gateway/payouts` → dedupe on `idempotency_key`; return `{ transaction_id, status: "SETTLED", settled_at }`.
- [ ] Keep an in-memory/Postgres `mock_payments` table keyed by `idempotency_key` to make payout idempotent.

**Acceptance:** Audit logger writes and returns a row; mock gateway responds on both routes; a repeated payout with the same key returns the same transaction.

---

## Phase 4 — Main Reconciliation Pipeline

### Stage 4.1 — Ingestion & Idempotency Gate
- [ ] Webhook `POST /webhook/invoices/ingest` with Header Auth (`X-Webhook-Secret`), Response Mode = `Respond to Webhook`.
- [ ] Code `Compute Idempotency Key`: SHA-256 of `vendor_id:invoice_id` (fallback to raw payload hash).
- [ ] **Authoritative dedupe (Postgres)** — `INSERT INTO invoices (...) VALUES (...) ON CONFLICT (idempotency_key) DO NOTHING RETURNING idempotency_key;`
  - Row returned → new; no row → duplicate.
  - Atomic Redis `INCR` lock (`invoice:lock:<key>`, 5-minute TTL) as the concurrency fast-path; Postgres remains authoritative.
- [x] Duplicate branch → Respond `200 { status: "ignored", reason: "duplicate_invoice" }` with `current_state` and a specific reason.
- [x] New branch → `Audit: RECEIVED` (actor `system`).
- [x] **Respond `202 Accepted` immediately** after audit/lock, before LLM work.
- [x] Redis lock is released on failure/reject; duplicate-after-claim also releases the lock.

### Stage 4.2 — Extraction & Strict Schema
- [ ] (Optional) `HTTP Request` download PDF → `Extract from File` if `file_url` provided.
- [ ] Basic LLM Chain with Chat Model (temp `0`) + Structured Output Parser (`Auto-Fix Format`, `additionalProperties:false`, required fields, `tax_rate` as decimal).
- [ ] Prompt instructs confidence scoring and tax normalization (`18% → 0.18`).
- [ ] Postgres `Persist Invoice Snapshot` upsert (extracted fields + `current_state='received'`).
- [ ] Apply Retry On Fail + timeout on the LLM node.

### Stage 4.3 — Parallel Lookups & Reconciliation
- [ ] `Fetch PO` (Postgres, **Always Output Data = ON**) by `po_number`.
- [ ] `Check Payment Gateway` (HTTP GET, Retry 3× / 2s).
- [ ] `Merge` (Combine by Position).
- [ ] Code `Reconciliation & Guardrail Rules`:
  - Constants: `AMOUNT_TOLERANCE=0.01`, `TAX_TOLERANCE=0.001`, `CONFIDENCE_THRESHOLD=0.95`, `AUTO_APPROVE_LIMIT=10000`.
  - Checks: PO exists, `status='OPEN'`, vendor match, amount, tax, gateway `already_paid`.
  - Cast numerics with `Number(...)`.
  - Output: `{ idempotency_key, extracted, po, discrepancies, lowConfidence, highValue, requiresHitl }`.

### Stage 4.4 — Routing: Auto vs HITL
- [ ] IF `Requires HITL?` on `requiresHitl`.

**Auto path**
- [ ] `Audit: MATCHED` → `Trigger Payout` (POST, includes `idempotency_key`) → `Audit: PAID`.

**HITL path**
- [ ] `Audit: FLAGGED` (details: discrepancies + confidence).
- [ ] Slack `Send and Wait for Response` (Approval), #finance-approvals, Capture Who Responded ON, optional Limit Wait Time (e.g. 24h).
- [ ] IF `data.approved === true`:
  - [ ] `Audit: APPROVED` with `actor = {{ $json.data.responder.id }}`.
  - [ ] `Trigger Approved Payout` → `Audit: PAID`.
- [ ] Else:
  - [ ] `Audit: REJECTED` with responder id.
  - [ ] Optional Redis lock release if vendor may resubmit.
- [ ] Timeout branch (if enabled): `Audit: FAILED` / escalate. **Note:** n8n 2.49 silently skips the node on `limitWaitTime` expiry, so this requires a separate scheduled stale-HITL sweeper rather than a downstream branch.

**Acceptance:** Clean invoice auto-pays; mismatch/high-value/duplicate paths behave per tests; every transition lands in `invoice_audit_log`; `invoices.current_state` matches the latest state.

---

## Phase 5 — Global Error Handling & Durability

**Tasks**
- [ ] Workflow `Global: Error Handler` starting with Error Trigger.
- [ ] `Audit: FAILED`:
  - `idempotency_key`: real key from error context if present, else `ERR-<executionId>`
  - `invoice_id`: from context if present, else `UNKNOWN_ERROR`
  - `state`: `failed`, `actor`: `system`
  - `details`: `{ workflow, error_message, node, execution_id }`
- [ ] Set Main workflow → Settings → Error Workflow = `Global: Error Handler`.
- [ ] Release Redis lock on failure (best-effort).
- [ ] Configure execution pruning so pause/HITL records are not deleted prematurely.

**Acceptance:** Forced node failure produces one `failed` audit row with the real key when available; no orphan locks after failure.

---

## Phase 6 — Verification & Test Suite

**Tasks**
- [ ] Create `scripts/test_webhooks.sh` parameterized by `WEBHOOK` + `SECRET` (support tunnel URL via env).
- [ ] Test cases:
  1. **Exact match** (INV-9001, PO-1001, 2500.00, 18%) → auto `matched` → `paid`.
  2. **Duplicate replay** (same vendor+invoice) → `200 ignored`, no new audit rows.
  3. **Amount mismatch** (INV-9002, PO-1003, 950 vs 800) → `flagged` → Slack card.
  4. **High value** (INV-9003, PO-1002, 14500 > 10000) → `flagged` → Slack card.
- [ ] SQL assertions:
  ```sql
  SELECT invoice_id, state, actor, created_at FROM invoice_audit_log ORDER BY audit_id;
  SELECT po_number, current_state FROM invoices ORDER BY updated_at;
  ```
  - [ ] Verify state sequence is monotonic per invoice.
  - [ ] Verify `DELETE`/`UPDATE` on audit log fails under worker role.
- [ ] Approve one Slack card → confirm `approved` → `paid`; decline another → confirm `rejected` and no payout.
- [ ] Replay a rejected invoice → confirm behavior matches chosen lock-release policy.

**Acceptance:** All four tests pass; audit ledger integrity confirmed; immutability enforced.

---

## Phase 7 — Hardening & Production Readiness (Optional but Recommended)

**Tasks**
- [x] Pin all images and record versions (`postgres:17-alpine`, `redis:7-alpine`, `n8n:2.49.9`); container resource limits remain optional.
- [ ] Put n8n behind TLS (reverse proxy) with a stable domain instead of ad-hoc tunnel.
- [ ] Move secrets to Docker secrets / a vault; rotate `N8N_ENCRYPTION_KEY` care.
- [x] Add DB logical backup + restore drill (`scripts/backup_db.sh`, `scripts/restore_db.sh`); PITR/WAL archiving remains optional.
- [ ] Add observability: structured logs, Grafana/Prometheus, Slack/email alert on `failed`. `scripts/healthcheck.sh` now exposes dependency health and stale/failed counters.
- [x] Add rate limiting / body-size limits on the ingest webhook (60 req/min per IP, 1 MiB body, required-field validation).
- [x] Add `payout_attempts` (`db/06_payout_attempts.sql`) and a gateway status endpoint for timeout recovery.
- [x] Document runbook: stale-HITL sweep, reject/resubmit policy, payout recovery, backup/restore, healthcheck.
- [x] Export versioned workflow JSON to `workflows/` after each change.

**Acceptance:** Restore drill succeeds; alerts fire on forced failure; workflows version-controlled. Restore drill verified; alerting is still healthcheck-driven.

---

## Phase 8 — Flagship Upgrades (portfolio hardening)

Four upgrades turn the working pipeline into a defensible portfolio project. Status is tracked honestly: implemented, partial, planned.

### #1 Single payout gate (Implemented)

**Problem:** The approve click was treated as sufficient authority. A malformed PDF extracted `vendor_id="VEN"` and `total_amount=0`, yet the HITL path still called the payout webhook. A human click must never be the only payer.

**What changed**
- `Payout Gate` (Code) runs on both payout paths (`Audit: MATCHED` and `Audit: APPROVED`); `IF Payout Allowed?` sends allowed items to `Trigger Payout`, blocked items to `Audit: PAYOUT BLOCKED` (`state=failed`, `actor=payout_gate`, issues in details).
- Gate blocks on: missing key/invoice/vendor/PO, non-positive or non-numeric amount, PO not found/closed, vendor/amount/tax mismatch, currency mismatch when both sides provide a currency, gateway already paid, and low confidence (<0.95) unless `reviewer_verified === true`. Reviewer verification clears only low confidence; hard financial mismatches are never click-cleared.
- `Normalize Extraction` converts low-confidence `0` amounts/tax to `null` so a failed read can never be paid as $0.
- Gateway: `Validate Payout Request` + `IF Payout Valid?` → 422 with issues; `IF Amount Matches?` → 409 on same key + different amount; replay with the same amount returns the original transaction with `idempotent_replay: true`.
- DB: `db/04_payout_guard.sql` adds `NOT VALID` CHECKs (`amount > 0`, non-blank `invoice_id`, non-blank `idempotency_key`) so legacy test rows are preserved while new rows are enforced, and adds append-only `invoice_review_actions` for corrections/verifications.

**Verified**
- Offline gate matrix 7/7 (`node scripts/test_payout_gate.js`, loads the real node code from the workflow JSON): bad `VEN`/$0 blocked; low confidence blocked; low confidence + verified allowed; verified + mismatch blocked; vendor mismatch blocked; already paid blocked; clean match allowed.
- Gateway: `0` → 422 `NON_POSITIVE_AMOUNT`; `-5` → 422; missing key → 422 `MISSING_IDEMPOTENCY_KEY`; valid → 200; replay → 200 same `transaction_id`; same key/different amount → 409 (`./scripts/test_payout_gateway.sh`, 7/7 checks).
- DB rejects `amount=0` at the constraint level.
- Auto-pay path re-verified end-to-end after the gate: a clean $2,500 PO-2026-1001 invoice went `received → matched → paid` with one `SETTLED` mock payment and no HITL. HITL path re-verified after the gate: the $14,500 high-value invoice `INV-DOC-APPROVE-224236` went `received → flagged → approved` (actor `U0CN2L4837E` / `chakriswamireddy`) `→ paid`, one `SETTLED` payment, txn `txn_ccec82fd8f9931e6`. Both payout paths are proven.

**Impact:** Payout is now impossible for the exact failure that motivated the project, even if a human clicks Approve, and repeated settlement is idempotent.

### #2 Extraction fix + local OCR + measurement (Implemented)

**Root cause:** `gen_pdf.py` emitted relative `0 -20 rmoveto` after each `show`; every line drifted right and ran off-page. The extractor recovered only 4 lines ending `Vendor ID: VEN`, and Gemini faithfully returned `vendor_id="VEN"`, `total_amount=0`, `tax_rate=0`, confidence 0.5. The model was not the bug; the fixture was.

**What changed**
- Generator now uses absolute `72 y moveto` per line and renders all fields.
- The malformed fixtures are retained in `benchmarks/fixtures/` (`invoice_approve_224235_malformed.pdf`, `invoice_decline_224235_malformed.pdf`) alongside corrected counterparts; `bad_pdf_extraction_and_gate.json` records the observed extraction and gate result. Do not “fix” the malformed fixtures.
- Added an extraction-only benchmark: `workflows/05_extraction_bench.json` (webhook → download → PDF/text → same Gemini chain/parser → JSON) plus `scripts/measure_extraction.py` and `scripts/bench_static_server.js`.
- Harness generates seeded synthetic invoices with ground truth (IDs, PO, vendor, multi-line items, amount/tax formatting variants, and deliberately missing fields to test abstention), renders 15 clean PDFs and 15 rasterized “photos”, and reports per-field accuracy split by source.
- Added a free, open-source OCR sidecar (`ocr/app.py`, `ocr.Dockerfile`, `ocr` compose service): FastAPI + Tesseract 5.5 + OpenCV + Pillow + pypdfium2. `POST /ocr` accepts raw image/PDF bytes, denoises/thresholds, renders PDF pages at 300 DPI, and returns `{text, pages, confidence, engine}`; it is internal-only at `http://ocr:8080` (host `127.0.0.1:8090`) with a healthcheck.
- Both extraction workflows route images directly to `OCR Invoice Image`; text-less/failed PDFs go `IF PDF Text?` → `Restore File Binary` → the same OCR node → `Prepare Invoice Text` → the existing Gemini chain. `IF Is PDF?` checks the file extension first (MIME fallback), and the OCR service identifies PDFs by `%PDF` magic bytes so mislabelled downloads still work.
- The logic is shared by `03_main_reconciliation.json` (41 nodes) and `05_extraction_bench.json` (15 nodes), both re-imported and published.

**Measured (seed 42, 30 invoices)**
| Source | n | Exact match | invoice_id | po_number | vendor_id | total_amount | tax_rate | line_items | Mean confidence |
|---|---|---|---|---|---|---|---|---|---|
| PDF | 15 | 15/15 (100%) | 100% | 100% | 100% | 100% | 100% | 100% | 0.990 |
| Photo | 15 | 15/15 (100%) | 100% | 100% | 100% | 100% | 100% | 100% | 0.990 |
| All | 30 | 30/30 (100%) | 100% | 100% | 100% | 100% | 100% | 100% | 0.990 |

Exact sad-path regression: the malformed PDF extracts `{invoice_id: INV-DOC-APPROVE-224235, po_number: PO-2026-1002, vendor_id: VEN, total_amount: null, tax_rate: null, confidence: 0.5}`; feeding that through the deployed gate yields `payout_allowed=false` with `MISSING_AMOUNT, VENDOR_MISMATCH, LOW_CONFIDENCE, MISSING_TAX` (see `benchmarks/fixtures/bad_pdf_extraction_and_gate.json`).

Photo and scanned-PDF paths are verified: the 30-invoice benchmark returned 30/30 exact; a separate image-only PDF (rendered from a benchmark invoice) returned 200 and extracted `INV-BENCH-0030` at `$7,153.62`, exercising the `Restore File Binary` fallback. The main workflow also paid `INV-OCR-MAIN-TEST-1` (`$2,500`, vendor `VEND-01`) from a PNG with confidence 1.0, `txn_7ba3a031962183a7`. Results are in `benchmarks/extraction_bench_42_20261202T192504Z.json`; the harness now paces calls (`--delay`, default 3s) to stay under the Gemini free-tier 15 req/min limit.

**Impact:** Clean PDFs and photographed/scanned invoices now extract reliably through a free, local OCR path. The remaining extraction risk is upstream LLM rate limiting (pacing/retries) and unusual layouts, not image input.

### #3 Safe retries (Implemented)

**Implemented**
- Durable idempotency key (vendor + invoice), DB primary key on `idempotency_key`, gateway replay/conflict semantics, same payout key on retry, DB guards. A repeated webhook or a repeated payout cannot create a second effect.
- Atomic Redis `INCR` lock (`invoice:lock:<key>`, 5-minute TTL) gives one winner per concurrent webhook; the Postgres claim remains the authoritative exactly-once gate. A concurrent test produced one `accepted`, one `duplicate_invoice`, and exactly one payment.
- Duplicate lookup now falls back to `invoice_id` when the vendor was missing or later corrected, and returns an explicit reason (`already_paid`, `duplicate_invoice`, or `invoice_rejected_resubmit_with_new_invoice_id`).
- Ingest validation rejects missing source fields and payloads over 1 MiB; a Redis per-IP counter caps ingest at 60 requests/minute.
- `payout_attempts` records `SETTLED`/`REPLAY`/`CONFLICT`/`REJECTED` outcomes. The gateway exposes `GET /webhook/mock-gateway/payout-status?idempotency_key=...`; both the main and correction-settlement workflows look up that status after a payout timeout before marking the invoice failed.
- `Scheduled: Stale HITL Sweeper` runs every 15 minutes and fails flagged invoices older than 24h; the main workflow re-checks `current_state='flagged'` before paying a late approval.
- Reject policy is explicit: the same `invoice_id` is treated as a duplicate; a resubmission must use a new invoice ID. Redis locks are released on reject/failure.

**Remaining**
- Add a live alert (Slack/email/Prometheus) on repeated `failed` audits; `scripts/healthcheck.sh` currently exposes the counters.

**Impact:** Retry safety is proven for concurrent webhooks, sequential replays, timeouts, stale HITL, and reject/resubmit; the remaining production gap is alert delivery.

### #4 React review console + correction settlement (Implemented)

**Stack:** React 18 + Vite 6 console, Node/Express 4 + `pg` API, PostgreSQL `console_api` role, and a 21-node n8n sub-workflow. Runs in compose as `console` (multi-stage `console.Dockerfile`) with a `fixtures` service serving source PDFs.

**What changed**
- `db/05_console.sql`: `invoices.source_url`, `v_invoice_review_queue`, and a least-privilege `console_api` role (SELECT on queue/detail tables, INSERT on review/audit, UPDATE on the invoice snapshot; no DELETE and no audit mutation).
- `api/server.js`: bearer-token auth for reviewer/admin; `/api/health`, `/api/me`, `/api/queue`, `/api/invoices/:key`, `/api/invoices/:key/source`, `POST /api/invoices/:key/corrections`, `POST /api/invoices/:key/settle`. A correction validates fields, appends `invoice_review_actions`, writes a `flagged` audit row, updates the snapshot, and calls the settlement webhook. Paid invoices return `409 invoice_already_paid`. The source proxy only allows localhost/allowlisted hosts and rewrites localhost to `N8N_SOURCE_BASE`.
- `Sub-Workflow: Correction Settlement` (`workflows/06_correction_settlement.json`): webhook `review/settle` (header auth) → load invoice + latest correction + PO → already-paid short-circuit → merge correction and set `reviewer_verified` **only when a correction/verification exists** → reconcile → the same `Payout Gate` → `approved` audit → gateway → `paid` audit; blocked corrections audit `failed` and never call the gateway. A direct settlement call without a correction leaves `reviewer_verified=false`, so low confidence is not cleared. The workflow now has the global error handler attached and looks up gateway status after a payout timeout before reporting failure.
- Console (`console/`): token sign-in, queue filters, invoice detail with source PDF, extracted-vs-PO comparison, correction form with reason/reviewer, payment card, audit timeline, and correction history. Paid invoices are read-only.
- `Persist Invoice Snapshot` now updates `vendor_id` (`COALESCE(NULLIF($9,''), vendor_id)`); historical `UNKNOWN_VENDOR` rows were backfilled where the extraction matches a real PO vendor.

**Verified**
- Happy path through the API (host and Docker): flagged `INV-CONSOLE-TEST-2/4/5` → correction → `approved` → `paid`; e.g. txn `txn_8247462193e51ddb` for $2,500. The snapshot updated to `VEND-01`, `2500.00`, confidence `0.990`, with exactly one `mock_payments` row.
- Gate path through settlement: a deliberately wrong correction (`VEND-02`, $999, 5%) returned `status=blocked` with `VENDOR_MISMATCH, AMOUNT_MISMATCH, TAX_MISMATCH`, state `failed`, and no payment.
- Direct admin settlement without a correction: a flagged low-confidence invoice returned `status=blocked` with `MISSING_AMOUNT, VENDOR_MISMATCH, LOW_CONFIDENCE, MISSING_TAX` and created no payment; the subsequent console correction paid $800 (txn `txn_86d0e7ec975aaa57`). A webhook call alone cannot clear low confidence.
- Idempotency: re-settling a paid invoice returned `already_paid`; a new correction on a paid invoice returns 409. Gateway replay behavior is unchanged.
- Source proxy returns `application/pdf` for 224236/224235; console health, queue, and detail return 200 with bearer tokens. The Docker `console` service was rebuilt and its correction path settled end-to-end over the compose network.
- Main-workflow persistence re-verified with a new clean ingest: `INV-VENDOR-FIX-TEST-1` (PO-2026-1001, $2,500) stored `vendor_id=VEND-01`, `source_url=http://fixtures:8099/...`, went `received → matched → paid` (txn `txn_1f40043c95d610a8`), and the console served its source PDF.

**Impact:** Replaces brittle Slack-only correction with an auditable review workflow, sets `reviewer_verified` from a real correction rather than a click, and gives the portfolio a UI that shows the product, not just the workflow canvas. The failed-correction and no-correction tests prove neither the console nor a direct settlement call can bypass financial mismatches or low confidence.

### Portfolio packaging

- Title: **AI Invoice Reconciliation with Human Review | n8n, React, PostgreSQL & Slack**.
- Loom narrative: start with the real `$0.00`/`VEN` failure, show the gate blocking it, then the corrected extraction, replay/idempotency, and one settlement. The failure is the hook; the guard is the story.
- Keep the sad-path PDF and the benchmark report in the repo as evidence.

---

## Import & Wiring (per-instance manual steps)

Credential and workflow IDs are instance-specific. The exported JSON now carries the live
instance's workflow IDs (including the real audit-logger ID `u1IMTore8jbFn9XG`), so re-importing
on this instance keeps the wiring. On a fresh instance with different IDs, reselect
**Sub-Workflow: Audit Logger** on every `Audit: ...` node after import.

1. Apply DB scripts in order from `db/01_schema.sql` through `db/07_invoice_id_guard.sql`. On an existing Compose database that already has scripts 01–06, apply script 07 with the database owner before importing the updated main workflow. Compose runs the init scripts automatically only for a fresh Postgres data volume.
2. Import in order: `01_audit_logger.json`, `02_mock_gateway.json`, `03_main_reconciliation.json`, `04_error_handler.json`, `06_correction_settlement.json`, `07_stale_hitl_sweeper.json` (UI → Import from File, or `n8n import:workflow --input=...`). Optionally import `05_extraction_bench.json` for the extraction benchmark.
3. Create credentials and re-select them on every node that uses them:
   - **Finance Ops DB** (Postgres) → host `postgres`, database `finance_ops`, user `n8n_finance_worker`, password `FINANCE_DB_PASSWORD`.
   - **Recon Redis** → host `redis`, port `6379`, password `REDIS_PASSWORD`.
   - **Google Gemini** → model `models/gemini-3.5-flash-lite`, temperature `0`.
   - **Slack OAuth2** → scopes `users:read`, `users:read.email`; enable **Capture Who Responded**; set signing secret; interactivity URL `https://<tunnel>/webhook-waiting-slack`.
   - **Ingest Webhook Secret** (Header Auth) → header `X-Webhook-Secret` = `INGEST_WEBHOOK_SECRET`.
   The correction settlement reuses **Finance Ops DB**, **Ingest Webhook Secret**, and the audit logger; no new n8n credential is required. Set `CONSOLE_DB_USER`, `CONSOLE_DB_PASSWORD`, `CONSOLE_REVIEWER_TOKEN`, and `CONSOLE_ADMIN_TOKEN` in `.env` for the console.
4. In **Main: Invoice Reconciliation** and **Sub-Workflow: Correction Settlement**, open each `Audit: ...` node and select **Sub-Workflow: Audit Logger**.
5. Main → Settings → Error Workflow → **Global: Error Handler**; do the same for **Sub-Workflow: Correction Settlement** and **Scheduled: Stale HITL Sweeper**.
6. Activate the main, mock-gateway, (optional) bench, **Sub-Workflow: Correction Settlement**, and **Scheduled: Stale HITL Sweeper** workflows. The audit logger is a true sub-workflow and needs no activation; the settlement webhook and sweeper schedule do.
7. Run `SECRET=... ./scripts/test_webhooks.sh` (use `SKIP_SQL=1` until the LLM/Slack credentials are configured).
8. Build/start the local OCR sidecar: `docker compose up -d --build ocr`, verify `curl http://localhost:8090/health`, then run `python3 scripts/measure_extraction.py --delay 3` for the 30-invoice benchmark; results land in `benchmarks/`.
9. Run `node scripts/test_payout_gate.js` and `./scripts/test_payout_gateway.sh` for the two guard regressions; the gateway script now also verifies the payout-status recovery endpoint.
10. Build and run the review console: `docker compose up -d --build console fixtures`, then open `http://localhost:3210` and paste the reviewer token. For local development: `cd console && npm ci && npm run build`, `cd api && npm ci`, then `CONSOLE_DIST=../console/dist N8N_SOURCE_BASE=http://localhost:8099 node api/server.js`.
11. Use a flagged invoice with a source PDF, submit a correction in the console, and confirm `invoice_review_actions`, `approved`/`paid` audit rows, and exactly one `mock_payments` row. A wrong correction must return `blocked` with no payment. `fixtures` serves `benchmarks/fixtures`; localhost source URLs are rewritten to `fixtures:8099` inside compose.
12. Run `./scripts/healthcheck.sh` for dependency health plus `flagged`, stale-HITL, `failed_last_hour`, and payout counters.
13. Run `./scripts/backup_db.sh`, then `./scripts/restore_db.sh backups/finance_ops_<stamp>.dump` for the restore drill. Trigger a manual sweep with `docker compose stop n8n && docker compose run --rm --no-deps --entrypoint n8n n8n execute --id=staleHitlSweep01 && docker compose start n8n` (or wait for the 15-minute schedule).

> n8n 2.x keeps a versioned copy in `workflow_history`; patch wiring through the UI or a
> re-import with the workflow `id` set, not by editing only the `workflow_entity` row.

### Invoice ID deduplication

Migration 07 serializes new claims for a known invoice ID in PostgreSQL at the
default `READ COMMITTED` isolation level. This covers concurrent ingests with
different idempotency keys and concurrent assignments of an ID discovered by OCR.
Existing duplicate rows remain intact. A new ingest with a claimed ID follows the
duplicate response path. A snapshot write that collides after extraction follows
the audited failure path before reconciliation. A conflicting console correction
rolls back and returns `409 invoice_id_already_in_use`.

After applying the migration, verify by submitting two concurrent ingests with
the same new invoice ID and different vendor IDs. Expect one accepted request,
one duplicate response, and one invoice row for that ID. Repeat with two distinct
file URLs whose documents extract to the same new invoice ID. Both can receive
`202` at intake, but only one should reach reconciliation. Confirm that the
other has a `snapshot_persistence_failed` audit and no payment.

## Definition of Done

- [ ] All Phases 0–6 acceptance criteria met.
- [ ] Four tests pass against a public URL.
- [x] Payout gate blocks the `VEN`/$0 fixture, zero/negative amounts, mismatches, and duplicate payouts; DB constraint rejects non-positive amounts.
- [x] Extraction benchmark run: PDF 15/15 and photo 15/15 exact (100%, 30/30 overall); local OCR sidecar verified on PNG and image-only PDF, including a main-workflow photo payout.
- [x] Audit log append-only verified at the DB-permission level.
- [x] Idempotency proven: duplicate webhook and repeated payout produce exactly one effect.
- [x] HITL approves/declines with correct actor identity and audit trail.
- [x] Review console correction path: correction → `reviewer_verified` → gate → exactly one payout; wrong corrections are blocked; paid invoices are locked.
- [x] Ingest limits: missing fields and >1 MiB payloads rejected; 60 req/min per-IP limit returns `429 rate_limited`.
- [x] Stale HITL: scheduled sweeper marks >24h flagged invoices `failed`; late approvals are blocked by the `current_state` re-check.
- [x] Payout recovery: `payout_attempts` populated and `payout-status` lookup recovers a settled transaction after a timeout.
- [x] Backup + restore drill: logical dump restored into a scratch DB with all core tables readable.
- [ ] Workflows exported to `workflows/` and committed; `benchmarks/` kept with results. Exports are current; this directory is not a git repository yet.

## Open Decisions

1. **Redis role** — resolved: the built-in Redis node `INCR` + TTL provides the atomic first-writer lock; no community node or Code-node `ioredis` is required.
2. **LLM provider & model** (affects structured-output reliability).
3. **Slack vs Microsoft Teams** for HITL.
4. **Lock-release policy on reject** — resolved: a rejected invoice is unlocked, but the same `invoice_id` is still treated as a duplicate; resubmission requires a new invoice ID.
5. **Confidence threshold** (0.95) and **auto-approve limit** ($10k) — confirm with finance.
6. **Photo OCR/vision**: resolved with the local Tesseract sidecar; an optional upgrade is a managed OCR/vision provider or routing images to Gemini multimodal for harder layouts.
7. **Reviewer verification transport** — resolved: the React console writes corrections + audit rows and the settlement workflow sets `reviewer_verified=true`; Slack remains the notification/approval channel.
8. **Source document storage**: the console proxies `source_url` with a localhost/host allowlist. Private Slack file URLs need an authenticated downloader, signed URLs, or object storage (S3/MinIO) before the PDF viewer is reliable outside the local fixtures demo.
