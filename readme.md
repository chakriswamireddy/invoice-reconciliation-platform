# Invoice Reconciliation Platform

Upload an invoice PDF, match it to a purchase order, review discrepancies, and
track the outcome through an audited workflow with simulated payouts.

- **Local deployment** uses [Docker Compose](docker-compose.yml) and [the setup guide](IMPLEMENTATION_PLAN.md#import--wiring-per-instance-manual-steps).
- **Hosted deployment** uses Vercel for the React console and Render for the API, n8n, OCR, Postgres, and Key Value. See [the deployment guide](DEPLOYMENT.md).

## Original implementation plan

## 1. Architecture & System Overview

This system uses **n8n as the sole orchestration and API backend**, eliminating the need for a custom web server or frontend application. **PostgreSQL 17** acts as the system of record and immutable audit store, **Redis 7** provides sub-millisecond idempotency locks, and **Slack (or Microsoft Teams)** serves as the Human-in-the-Loop (HITL) approval interface.

### System Flow & State Transitions

```mermaid
flowchart TD
    A[Webhook / Email Trigger] --> B[Generate SHA-256 Idempotency Key]
    B --> C{Redis Key Exists?}
    C -- Yes --> D[Return 200 Duplicate Ignored]
    C -- No --> E[Redis SET NX + TTL 24h]
    E --> F[Audit Sub-Workflow: RECEIVED]
    F --> G[Extract Text / Vision OCR + Strict JSON Schema]
    G --> H[Parallel Lookup: Postgres PO + Payment Gateway API]
    H --> I[Reconciliation Engine: Amount, Tax, Confidence Check]
    I --> J{Discrepancy OR Conf < 0.95 OR Amount > 10k?}
    J -- No --> K[Audit Sub-Workflow: MATCHED]
    K --> L[Execute Payout API]
    L --> M[Audit Sub-Workflow: PAID]
    J -- Yes --> N[Audit Sub-Workflow: FLAGGED]
    N --> O[Slack/Teams Interactive Approval Card - Pause]
    O --> P{Manager Decision}
    P -- Approve --> Q[Audit Sub-Workflow: APPROVED]
    Q --> L
    P -- Reject --> R[Audit Sub-Workflow: REJECTED]
```

### Repository Structure

```text
invoice-reconciliation-n8n/
├── docker-compose.yml          # n8n, PostgreSQL 17, Redis 7
├── .env.example                # Environment variables & secrets template
├── db/
│   ├── 01_schema.sql           # Tables, indexes, and append-only RBAC permissions
│   └── 02_seed.sql             # Sample Purchase Orders for testing
├── workflows/                  # Exported n8n JSON backups (version-controlled)
│   ├── 01_audit_logger.json
│   ├── 02_mock_gateway.json
│   ├── 03_main_reconciliation.json
│   └── 04_error_handler.json
└── scripts/
    └── test_webhooks.sh        # Automated curl test suite
```

---

## 2. Phase 1: Infrastructure & Local Setup

### 2.1 Environment Variables (`.env`)

Create a `.env` file in the project root:

```env
# n8n Core
N8N_ENCRYPTION_KEY=replace_with_32_char_random_hex_string
N8N_HOST=localhost
N8N_PORT=5678
N8N_PROTOCOL=http
WEBHOOK_URL=[https://your-public-tunnel-url.trycloudflare.com/](https://your-public-tunnel-url.trycloudflare.com/)

# Execution Persistence (Required for HITL pause/resume)
EXECUTIONS_DATA_SAVE_ON_SUCCESS=all
EXECUTIONS_DATA_SAVE_ON_ERROR=all
EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS=true

# PostgreSQL
POSTGRES_USER=n8n_admin
POSTGRES_PASSWORD=strong_admin_password
POSTGRES_DB=n8n
FINANCE_DB_USER=n8n_finance_worker
FINANCE_DB_PASSWORD=strong_worker_password

# Webhook Auth
INGEST_WEBHOOK_SECRET=whsec_test_secret_token_123
```

### 2.2 Docker Compose (`docker-compose.yml`)

```yaml
services:
  postgres:
    image: postgres:17-alpine
    container_name: recon-postgres
    restart: unless-stopped
    environment:
      POSTGRES_USER: ${POSTGRES_USER}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: ${POSTGRES_DB}
    ports:
      - "5432:5432"
    volumes:
      - postgres_data:/var/lib/postgresql/data
      - ./db:/docker-entrypoint-initdb.d
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}"]
      interval: 5s
      timeout: 5s
      retries: 5

  redis:
    image: redis:7-alpine
    container_name: recon-redis
    restart: unless-stopped
    command: redis-server --appendonly yes
    ports:
      - "6379:6379"
    volumes:
      - redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 5

  n8n:
    image: docker.n8n.io/n8nio/n8n:latest
    container_name: recon-n8n
    restart: unless-stopped
    ports:
      - "5678:5678"
    environment:
      - DB_TYPE=postgresdb
      - DB_POSTGRESDB_HOST=postgres
      - DB_POSTGRESDB_PORT=5432
      - DB_POSTGRESDB_DATABASE=${POSTGRES_DB}
      - DB_POSTGRESDB_USER=${POSTGRES_USER}
      - DB_POSTGRESDB_PASSWORD=${POSTGRES_PASSWORD}
      - N8N_ENCRYPTION_KEY=${N8N_ENCRYPTION_KEY}
      - WEBHOOK_URL=${WEBHOOK_URL}
      - EXECUTIONS_DATA_SAVE_ON_SUCCESS=${EXECUTIONS_DATA_SAVE_ON_SUCCESS}
      - EXECUTIONS_DATA_SAVE_ON_ERROR=${EXECUTIONS_DATA_SAVE_ON_ERROR}
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
    volumes:
      - n8n_data:/home/node/.n8n

volumes:
  postgres_data:
  redis_data:
  n8n_data:
```

### 2.3 Expose Local Webhooks for Slack/Teams Callbacks

Slack interactive buttons require a public HTTPS callback URL:

```bash
# Start a temporary Cloudflare tunnel (no account required)
cloudflared tunnel --url http://localhost:5678
```

Copy the generated `https://*.trycloudflare.com/` URL into `WEBHOOK_URL` in `.env` and restart n8n (`docker compose up -d n8n`).

---

## 3. Phase 2: Database Schema & Immutability Guardrails

### 3.1 Schema & Append-Only Permissions (`db/01_schema.sql`)

```sql
-- Create dedicated application database
CREATE DATABASE finance_ops;
\c finance_ops;

-- 1. Purchase Orders (Master Reference Data)
CREATE TABLE purchase_orders (
    po_number VARCHAR(64) PRIMARY KEY,
    vendor_id VARCHAR(64) NOT NULL,
    vendor_name VARCHAR(255) NOT NULL,
    currency VARCHAR(3) NOT NULL DEFAULT 'USD',
    expected_amount NUMERIC(12, 2) NOT NULL,
    expected_tax_rate NUMERIC(5, 4) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'OPEN',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Processed Invoices (Secondary DB-level idempotency & current state snapshot)
CREATE TABLE invoices (
    idempotency_key VARCHAR(64) PRIMARY KEY,
    invoice_id VARCHAR(64) NOT NULL,
    po_number VARCHAR(64),
    vendor_id VARCHAR(64) NOT NULL,
    total_amount NUMERIC(12, 2) NOT NULL,
    tax_rate NUMERIC(5, 4) NOT NULL,
    confidence_score NUMERIC(4, 3) NOT NULL,
    current_state VARCHAR(32) NOT NULL,
    extracted_payload JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Immutable Audit Log (Append-Only Ledger)
CREATE TABLE invoice_audit_log (
    audit_id BIGSERIAL PRIMARY KEY,
    idempotency_key VARCHAR(64) NOT NULL,
    invoice_id VARCHAR(64) NOT NULL,
    state VARCHAR(32) NOT NULL CHECK (
        state IN ('received', 'matched', 'flagged', 'approved', 'rejected', 'paid', 'failed')
    ),
    actor VARCHAR(128) NOT NULL,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_idempotency ON invoice_audit_log(idempotency_key);
CREATE INDEX idx_audit_invoice_id ON invoice_audit_log(invoice_id);
CREATE INDEX idx_audit_created_at ON invoice_audit_log(created_at DESC);

-- 4. Least-Privilege Role for n8n Workflows
CREATE ROLE n8n_finance_worker WITH LOGIN PASSWORD 'strong_worker_password';
GRANT CONNECT ON DATABASE finance_ops TO n8n_finance_worker;
GRANT USAGE ON SCHEMA public TO n8n_finance_worker;

-- Read-only on Purchase Orders
GRANT SELECT ON purchase_orders TO n8n_finance_worker;

-- Read/Write on Invoices snapshot
GRANT SELECT, INSERT, UPDATE ON invoices TO n8n_finance_worker;

-- APPEND-ONLY on Audit Log (No UPDATE or DELETE granted)
GRANT SELECT, INSERT ON invoice_audit_log TO n8n_finance_worker;
GRANT USAGE, SELECT ON SEQUENCE invoice_audit_log_audit_id_seq TO n8n_finance_worker;
```

### 3.2 Seed Data (`db/02_seed.sql`)

```sql
\c finance_ops;

INSERT INTO purchase_orders (po_number, vendor_id, vendor_name, expected_amount, expected_tax_rate, status)
VALUES
    ('PO-2026-1001', 'VEND-01', 'Acme Cloud Services', 2500.00, 0.1800, 'OPEN'),
    ('PO-2026-1002', 'VEND-02', 'Global Logistics Ltd', 14500.00, 0.0500, 'OPEN'),
    ('PO-2026-1003', 'VEND-03', 'Apex Hardware Corp', 800.00, 0.1200, 'OPEN');
```

---

## 4. Phase 3: Supporting Workflows in n8n

Configure credentials in n8n UI (**Credentials → New**):
1. **Postgres (`Finance Ops DB`)**: Host `postgres`, Database `finance_ops`, User `n8n_finance_worker`.
2. **Redis (`Recon Redis`)**: Host `redis`, Port `6379`.
3. **LLM Provider** (OpenAI / Anthropic / Google Gemini / Ollama) & **Slack OAuth2**.

### 4.1 Workflow 1: `Sub-Workflow: Audit Logger`

Centralizes all state transitions so audit writes are uniform and atomic.

1. **Execute Workflow Trigger**
   * Input fields: `idempotency_key` (String), `invoice_id` (String), `state` (String), `actor` (String), `details` (Object).
2. **Postgres (`Insert Audit Row`)**
   * Operation: `Execute Query`
   * Query:
     ```sql
     INSERT INTO invoice_audit_log (idempotency_key, invoice_id, state, actor, details)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING audit_id, created_at;
     ```
   * Query Parameters: `{{ [$json.idempotency_key, $json.invoice_id, $json.state, $json.actor, JSON.stringify($json.details || {})] }}`

### 4.2 Workflow 2: `Mock Payment Gateway API`

Simulates external payment ledger checks and payout execution without external code.

* **Branch A (Check Existing Payments):**
  1. **Webhook**: Method `GET`, Path `mock-gateway/payments`
  2. **Respond to Webhook**: Returns JSON:
     ```json
     {
       "po_number": "{{ $json.query.po }}",
       "already_paid": false,
       "paid_amount": 0,
       "gateway_status": "CLEAR"
     }
     ```
* **Branch B (Execute Payout):**
  1. **Webhook**: Method `POST`, Path `mock-gateway/payouts`
  2. **Respond to Webhook**: Returns JSON:
     ```json
     {
       "transaction_id": "txn_{{ $now.toMillis() }}",
       "status": "SETTLED",
       "settled_at": "{{ $now.toISO() }}"
     }
     ```

---

## 5. Phase 4: Main Reconciliation Pipeline (`Main: Invoice Reconciliation`)

### Stage 1: Ingestion & Idempotency Guard

1. **Webhook (`Ingest Invoice`)**
   * HTTP Method: `POST`, Path: `invoices/ingest`
   * Authentication: `Header Auth` (`X-Webhook-Secret: whsec_test_secret_token_123`)
   * Response Mode: `Using 'Respond to Webhook' Node`
2. **Code (`Compute Idempotency Key`)**
   ```javascript
   const crypto = require('crypto');

   const body = $json.body || $json;
   const vendorId = String(body.vendor_id || 'UNKNOWN_VENDOR').trim();
   const invoiceId = String(body.invoice_id || '').trim();

   // Hash vendor + invoice_id (fallback to raw payload hash if invoice_id not yet extracted)
   const material = invoiceId
     ? `${vendorId}:${invoiceId}`
     : JSON.stringify(body);

   const idempotency_key = crypto
     .createHash('sha256')
     .update(material)
     .digest('hex');

   return [{
     json: {
       idempotency_key,
       vendor_id: vendorId,
       raw_invoice_id: invoiceId || 'PENDING_OCR',
       raw_text: body.raw_text || '',
       file_url: body.file_url || null
     }
   }];
   ```
3. **Redis (`Acquire Cache Lock`)**
   * Operation: `Incr`, Key: `invoice:lock:{{ $json.idempotency_key }}`, Expire: `true`, TTL: `300`.
   * `INCR` is atomic: only the first concurrent request gets `1`; duplicates get `2` or higher.
4. **IF (`IF Cache Lock Acquired?`)**
   * Condition: `{{ Number(Object.values($json)[0]) }}` `equals` `1`.
   * **True Branch → Claim the invoice in Postgres (Step 5)**
   * **False Branch → `Lookup Existing Invoice` → `Respond Duplicate` (200)**
     * Response: `status=ignored`, `reason=already_paid|duplicate_invoice|invoice_rejected_resubmit_with_new_invoice_id`, plus `current_state`.
     * If the first request is still before its DB insert, the lookup returns `status=processing`, `reason=in_progress`.
5. **Postgres (`Claim Idempotency Key`)**
   * Insert `invoices` with `ON CONFLICT (idempotency_key) DO NOTHING`; also reject an existing non-`PENDING_OCR` `invoice_id`.
   * **Claimed → `Cache Lock`** (`Set` `invoice:lock:<key>` = `1`, TTL `86400`) → `Audit: RECEIVED`.
   * **Not claimed → `Release Duplicate Lock`** (`Delete` `invoice:lock:<key>`) → `Lookup Existing Invoice` → `Respond Duplicate`.
6. **Execute Workflow (`Audit: RECEIVED`)**
   * Target: `Sub-Workflow: Audit Logger`
   * Payload: `state: "received"`, `actor: "system"`, `invoice_id: "{{ $('Compute Idempotency Key').item.json.raw_invoice_id }}"`

---

### Stage 2: OCR / LLM Extraction & Strict Schema Validation

*(Optional)* If `file_url` is provided as a PDF binary, insert **HTTP Request (Download PDF)** → **Extract from File (PDF)** prior to the LLM chain.

1. **Basic LLM Chain (`Extract Invoice Entities`)**
   * Prompt:
     ```text
     Extract structured invoice fields from the text below.
     Set confidence_score between 0.0 and 1.0 based on clarity and completeness of invoice_id, po_number, total_amount, and tax_rate.
     Normalize tax_rate as a decimal (e.g., 18% -> 0.18).

     Invoice Content:
     {{ $('Compute Idempotency Key').item.json.raw_text }}
     ```
   * Attach **Chat Model** (Temperature `0`) and **Structured Output Parser** sub-node.
2. **Structured Output Parser Configuration**
   * Enable **Auto-Fix Format**.
   * JSON Schema:
     ```json
     {
       "type": "object",
       "additionalProperties": false,
       "properties": {
         "invoice_id": { "type": "string" },
         "po_number": { "type": "string" },
         "vendor_id": { "type": "string" },
         "total_amount": { "type": "number" },
         "tax_rate": { "type": "number" },
         "confidence_score": { "type": "number", "minimum": 0, "maximum": 1 },
         "line_items": {
           "type": "array",
           "items": {
             "type": "object",
             "properties": {
               "description": { "type": "string" },
               "quantity": { "type": "number" },
               "unit_price": { "type": "number" },
               "line_total": { "type": "number" }
             },
             "required": ["description", "quantity", "unit_price", "line_total"]
           }
         }
       },
       "required": ["invoice_id", "po_number", "vendor_id", "total_amount", "tax_rate", "confidence_score", "line_items"]
     }
     ```
3. **Respond to Webhook (`202 Accepted`)**
   * Acknowledge ingestion immediately (`{ "status": "accepted", "idempotency_key": "..." }`) so upstream callers do not time out during LLM/HITL steps.

---

### Stage 3: Parallel Mini-ETL & Reconciliation Engine

Branch out from `Extract Invoice Entities` to two parallel nodes:

1. **Postgres (`Fetch PO`)**
   * **Important Node Setting:** Enable **Always Output Data** (`Settings → Always Output Data = ON`) so missing POs return an empty object instead of halting the branch.
   * Query:
     ```sql
     SELECT po_number, vendor_id, expected_amount, expected_tax_rate, status
     FROM purchase_orders
     WHERE po_number = $1;
     ```
   * Parameters: `{{ [$json.output.po_number] }}`
2. **HTTP Request (`Check Payment Gateway`)**
   * Method: `GET`, URL: `http://localhost:5678/webhook/mock-gateway/payments?po={{ $json.output.po_number }}`
   * Enable **Retry On Fail** (3 attempts, 2000ms interval).
3. **Merge (`Wait for Lookups`)**
   * Mode: `Combine` → `Combine by Position` (Input 1: `Fetch PO`, Input 2: `Check Payment Gateway`).
4. **Code (`Reconciliation & Guardrail Rules`)**
   ```javascript
   const meta = $('Compute Idempotency Key').first().json;
   const extracted = $('Extract Invoice Entities').first().json.output;
   const po = $('Fetch PO').first().json;
   const gateway = $('Check Payment Gateway').first().json;

   const AMOUNT_TOLERANCE = 0.01;
   const TAX_TOLERANCE = 0.001;
   const CONFIDENCE_THRESHOLD = 0.95;
   const AUTO_APPROVE_LIMIT = 10000.00;

   const discrepancies = [];

   // 1. PO Existence & Status Checks
   if (!po || !po.po_number) {
     discrepancies.push(`PO_NOT_FOUND: ${extracted.po_number}`);
   } else {
     if (po.status !== 'OPEN') {
       discrepancies.push(`PO_CLOSED: status is ${po.status}`);
     }
     if (po.vendor_id !== extracted.vendor_id) {
       discrepancies.push(`VENDOR_MISMATCH: expected ${po.vendor_id}, got ${extracted.vendor_id}`);
     }
     if (Math.abs(extracted.total_amount - Number(po.expected_amount)) > AMOUNT_TOLERANCE) {
       discrepancies.push(`AMOUNT_MISMATCH: expected ${po.expected_amount}, got ${extracted.total_amount}`);
     }
     if (Math.abs(extracted.tax_rate - Number(po.expected_tax_rate)) > TAX_TOLERANCE) {
       discrepancies.push(`TAX_MISMATCH: expected ${po.expected_tax_rate}, got ${extracted.tax_rate}`);
     }
   }

   // 2. Duplicate Payout Gateway Check
   if (gateway && gateway.already_paid === true) {
     discrepancies.push(`GATEWAY_ALREADY_PAID: paid_amount=${gateway.paid_amount}`);
   }

   // 3. Guardrail Evaluation
   const lowConfidence = extracted.confidence_score < CONFIDENCE_THRESHOLD;
   const highValue = extracted.total_amount > AUTO_APPROVE_LIMIT;
   const requiresHitl = discrepancies.length > 0 || lowConfidence || highValue;

   return [{
     json: {
       idempotency_key: meta.idempotency_key,
       extracted,
       po: po?.po_number ? po : null,
       discrepancies,
       lowConfidence,
       highValue,
       requiresHitl
     }
   }];
   ```

---

### Stage 4: Guardrails & Human-in-the-Loop (HITL)

1. **IF (`Requires HITL?`)**
   * Condition: `{{ $json.requiresHitl }}` `is true`

#### Path A: Auto-Match (`requiresHitl === false`)
1. **Execute Workflow (`Audit: MATCHED`)** → `state: "matched"`, `actor: "system"`.
2. **HTTP Request (`Trigger Payout`)** → `POST http://localhost:5678/webhook/mock-gateway/payouts` with `{ "invoice_id": "{{ $json.extracted.invoice_id }}", "amount": {{ $json.extracted.total_amount }} }`.
3. **Execute Workflow (`Audit: PAID`)** → `state: "paid"`, `actor: "system"`, `details: {{ $json }}`.

#### Path B: Flagged for Human Review (`requiresHitl === true`)
1. **Execute Workflow (`Audit: FLAGGED`)**
   * `state: "flagged"`, `actor: "system"`, `details: { "discrepancies": $json.discrepancies, "confidence": $json.extracted.confidence_score }`.
2. **Slack (`Manager Approval Card`)**
   * Resource: `Message`, Operation: `Send and Wait for Response`
   * Channel: `#finance-approvals`
   * Response Type: `Approval` (Approval Options: `Approve` / `Decline`)
   * Message:
     ```text
     *Invoice Reconciliation Review Required*
     • *Invoice ID:* {{ $json.extracted.invoice_id }}
     • *PO Number:* {{ $json.extracted.po_number }}
     • *Amount:* ${{$json.extracted.total_amount }}
     • *OCR Confidence:* {{ ($json.extracted.confidence_score * 100).toFixed(1) }}%
     • *Flags:* {{ $json.discrepancies.length ? $json.discrepancies.join(', ') : 'High Value / Low Confidence' }}
     ```
3. **IF (`Manager Approved?`)**
   * Condition: `{{ $json.data.approved }}` `is true`
   * **True Branch (Approved):**
     1. **Execute Workflow (`Audit: APPROVED`)** → `state: "approved"`, `actor: "{{ $json.data.user.id || 'slack_approver' }}"`.
     2. **HTTP Request (`Trigger Approved Payout`)** → `POST http://localhost:5678/webhook/mock-gateway/payouts`.
     3. **Execute Workflow (`Audit: PAID`)** → `state: "paid"`, `actor: "system"`.
   * **False Branch (Rejected):**
     1. **Execute Workflow (`Audit: REJECTED`)** → `state: "rejected"`, `actor: "{{ $json.data.user.id || 'slack_approver' }}"`.
     2. **Redis (`Release Lock On Failure`)** → Delete `invoice:lock:{{ $('Reconciliation & Guardrail Rules').first().json.idempotency_key }}`. The same `invoice_id` is still treated as a duplicate; a corrected resubmission must use a new invoice ID.

---

## 6. Phase 5: Global Error Handling (`Global: Error Handler`)

1. Create a workflow starting with **Error Trigger**.
2. Add **Execute Workflow (`Audit: FAILED`)**:
   * `idempotency_key`: `{{ $json.execution?.id || 'unknown' }}`
   * `invoice_id`: `UNKNOWN_ERROR`
   * `state`: `failed`
   * `actor`: `system`
   * `details`: `{ "workflow": "{{ $json.workflow.name }}", "error_message": "{{ $json.execution.error.message }}", "node": "{{ $json.execution.lastNodeExecuted }}" }`
3. Open **Main: Invoice Reconciliation → Settings (⋮) → Error Workflow** and select `Global: Error Handler`.

---

## 7. Phase 6: Verification & Test Suite (`scripts/test_webhooks.sh`)

Run these four test cases against your active webhook URL to verify every guardrail:

```bash
#!/usr/bin/env bash
WEBHOOK="http://localhost:5678/webhook/invoices/ingest"
SECRET="whsec_test_secret_token_123"

echo "--- Test 1: Exact Match (Auto-Approve & Payout) ---"
curl -s -X POST "$WEBHOOK" \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Secret: $SECRET" \
  -d '{
    "vendor_id": "VEND-01",
    "invoice_id": "INV-9001",
    "raw_text": "INVOICE INV-9001 | PO: PO-2026-1001 | Vendor: VEND-01 | Item: Cloud Hosting | Qty: 1 | Unit Price: 2500.00 | Tax: 18% | Total: 2500.00"
  }' && echo ""

echo "--- Test 2: Duplicate Replay (Blocked by Redis Idempotency) ---"
curl -s -X POST "$WEBHOOK" \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Secret: $SECRET" \
  -d '{
    "vendor_id": "VEND-01",
    "invoice_id": "INV-9001",
    "raw_text": "Duplicate replay"
  }' && echo ""

echo "--- Test 3: Amount Mismatch (Triggers HITL Slack Card) ---"
curl -s -X POST "$WEBHOOK" \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Secret: $SECRET" \
  -d '{
    "vendor_id": "VEND-03",
    "invoice_id": "INV-9002",
    "raw_text": "INVOICE INV-9002 | PO: PO-2026-1003 | Vendor: VEND-03 | Item: Switches | Qty: 2 | Unit Price: 475.00 | Tax: 12% | Total: 950.00"
  }' && echo ""

echo "--- Test 4: High-Value Threshold > $10,000 (Triggers HITL Slack Card) ---"
curl -s -X POST "$WEBHOOK" \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Secret: $SECRET" \
  -d '{
    "vendor_id": "VEND-02",
    "invoice_id": "INV-9003",
    "raw_text": "INVOICE INV-9003 | PO: PO-2026-1002 | Vendor: VEND-02 | Item: Freight | Qty: 1 | Unit Price: 14500.00 | Tax: 5% | Total: 14500.00"
  }' && echo ""
```

### Verify Audit Ledger Integrity

```sql
-- Confirm append-only state transitions
SELECT audit_id, invoice_id, state, actor, details, created_at
FROM invoice_audit_log
ORDER BY audit_id ASC;

-- Confirm immutability (must return ERROR: permission denied for table invoice_audit_log)
SET ROLE n8n_finance_worker;
DELETE FROM invoice_audit_log;
```
