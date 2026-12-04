# Deploy the invoice reconciliation platform

## Durable PDF storage on Render Free

The API can store uploaded PDFs in the existing Neon finance database. On an
existing database, apply the additive migration as the Neon owner:

```bash
CONSOLE_DB_USER=console_api psql -X -v ON_ERROR_STOP=1 -d finance_ops -f db/08_console_uploads.sql
```

Use your configured Neon owner connection with TLS. Set
`UPLOAD_STORAGE=postgres` on the API, retain the existing `SOURCE_SIGNING_KEY`,
and set `PUBLIC_SOURCE_BASE` to the public API origin. The API health check
checks that the runtime role can read the PDF table. Existing files remain
readable when the original upload directory is still mounted. Copy any PDFs
you need to retain before retiring that filesystem.

## Purchase order management

Apply the purchase-order permissions migration as the Neon owner before
administrators create, edit, or delete purchase orders:

```bash
CONSOLE_DB_USER=console_api psql -X -v ON_ERROR_STOP=1 -d finance_ops -f db/09_console_purchase_orders.sql
```

Administrators can close an order by editing its status. The API rejects
deletion of orders already referenced by an invoice.

## Render Free with a separate Docker host

Use this path when you have an always-on Docker host and want to avoid paid
Render resources. Vercel serves the UI, a single Render Free web service
proxies API requests, and Docker Compose on your host runs the API, n8n and OCR.
Neon stores the finance records and n8n execution state. A Docker volume on the
host stores uploaded PDFs. PostgreSQL handles upload rate limiting and duplicate claims.
Render Free can take about a minute to wake after idle time.

1. Run `bash scripts/setup_neon.sh <direct-neon-hostname> <owner-role>`.
   Enter your Neon owner password when prompted. The script creates
   `finance_ops` and `n8n`, applies the finance migrations, tests the runtime
   roles, and saves their credentials and the signing key in `.env.neon`.
2. On the Docker host, copy `.env.example` to `.env` if needed. Set the
   console and webhook secrets. Set `CONSOLE_ALLOWED_ORIGINS` to the Vercel
   production origin. Set `WEBHOOK_URL` to the n8n public HTTPS origin with
   a trailing slash. Keep the n8n encryption key stable.
3. On Docker Compose 2.24.4 or newer, start the stack:

   ```bash
   hosted=(docker compose --env-file .env --env-file .env.neon \
     -f docker-compose.yml -f docker-compose.hosted.yml)
   "${hosted[@]}" up -d --build
   ```

   Forward the public API hostname to `127.0.0.1:3210` using your HTTPS
   reverse proxy. Forward the n8n hostname to `127.0.0.1:5678`, with access
   restricted until you create the n8n owner account.
4. For a fresh n8n instance, import the bundled
   workflows once with the commands below. Importing by ID can replace an
   existing workflow, so use the UI to review updates on an existing instance.

   ```bash
   "${hosted[@]}" stop n8n
   "${hosted[@]}" run --rm --no-deps \
     --entrypoint n8n n8n import:workflow --separate --input=/opt/invoice-workflows
   "${hosted[@]}" up -d n8n
   ```

   Follow [the n8n wiring steps below](#wire-n8n) using the direct Neon
   finance DB hostname with TLS and `FINANCE_DB_PASSWORD` from `.env.neon`.
   Use the same `INGEST_WEBHOOK_SECRET` for the n8n header credential.
5. In Render, manually create **one Free Web Service** from this repository
   with the Docker runtime and **Dockerfile Path** `./render-relay.Dockerfile`.
   Set `API_UPSTREAM` to the Docker host's public API HTTPS origin
   (no trailing slash, for example `https://api.invoice.example.com`).
   Set the health check path to `/healthz`. Verify the full route at the
   Render service's `/api/health` endpoint.
6. In Vercel, deploy the `console` root directory with
   `VITE_API_BASE_URL` set to the Render Free service origin.

The workflow image packages the exported JSON and runs the pinned n8n server.
Configure instance credentials after import. Builds and restarts leave the
database's existing workflows intact.

## Paid Render Blueprint

The React console is a static Vite build on Vercel. The browser calls the
Express API on Render directly, including PDF uploads. Render also hosts n8n,
private OCR and PostgreSQL.
The mock gateway records simulated settlements.

### Create the services

1. In Vercel, import this repository and set **Root Directory** to `console`.
   Note the production domain. The project uses the Vite configuration in
   `console/vercel.json`.
2. In Render, create a **Blueprint** from this repository's `render.yaml`.
   The Blueprint uses paid instances and disks in Singapore. Review the
   resource plans before creating it.
3. Supply the requested configuration on Render. Use the exact Vercel origin,
   for example `https://your-project.vercel.app`, as
   `CONSOLE_ALLOWED_ORIGINS`. Add additional trusted origins as a
   comma-separated list if needed. Assign strong role passwords and save the
   `CONSOLE_DB_PASSWORD` for the database step below. Set the n8n
   `WEBHOOK_URL` to its actual public HTTPS URL, with a trailing slash. If
   Render assigns a different hostname during provisioning, update it and
   redeploy n8n before setting up Slack. The Blueprints generate tokens and
   signing keys. Keep them stable across deployments.
4. Set `VITE_API_BASE_URL` to the public Render API origin in Vercel and deploy
   or redeploy the frontend. This value is public and baked into the build.
   Keep database credentials, console passwords, and webhook secrets in
   Render or n8n.

### Initialize PostgreSQL

The Blueprint creates the `finance_ops` database. n8n automatically creates
its internal tables there. Apply the finance migrations using the Render
database owner's external connection URL. The API and the n8n finance
credential use separate application roles.

Temporarily allow your current IP in the Render database's external access
settings. Use the external connection URL with TLS from Render's Connect menu.
In a Bash terminal at the repo root:

```bash
read -rsp 'Render Postgres external URL: ' RENDER_DATABASE_URL; echo
read -rsp 'Console database password set in Render: ' CONSOLE_DB_PASSWORD; echo
read -rsp 'New finance worker database password: ' FINANCE_DB_PASSWORD; echo
export CONSOLE_DB_PASSWORD FINANCE_DB_PASSWORD
export CONSOLE_DB_USER=console_api FINANCE_DB_USER=n8n_finance_worker

(
  set -e
  for migration in db/0[1-9]_*.sql db/10_*.sql; do
    psql "$RENDER_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$migration"
  done
)
unset RENDER_DATABASE_URL CONSOLE_DB_PASSWORD FINANCE_DB_PASSWORD
```

Remove the temporary database allowlist entry afterward. The Render API's
database health check may fail until the console role has been created. If
Render reports a failed initial deploy, redeploy the API after the migrations
succeed.

## Upgrade existing n8n deployments

Apply the additive migration as the finance database owner before publishing
the updated Main Reconciliation workflow:

```bash
FINANCE_DB_USER=n8n_finance_worker psql -X -v ON_ERROR_STOP=1 \
  -d finance_ops -f db/10_ingest_rate_limits.sql
```

Import and publish Main Reconciliation using its existing workflow ID. The
same Finance Ops DB credential now handles the per-minute rate limit and
duplicate claim. Remove any dedicated cache service after verifying uploads.

## Wire n8n

1. Create the n8n owner account. Import **Audit Logger**, **Mock Gateway**,
   **Main Reconciliation**, **Global Error Handler**, **Correction Settlement**,
   and **Stale HITL Sweeper** from `workflows/`.
2. Reselect the **Finance Ops DB** credential with the Render internal
   PostgreSQL host, database `finance_ops`, and the
   `n8n_finance_worker` role from the migration step.
3. Create the **Ingest Webhook Secret** header-auth credential using header
   `X-Webhook-Secret` and the API service's generated
   `INGEST_WEBHOOK_SECRET`. Assign it to ingest and correction webhook nodes,
   **all three mock gateway webhook nodes**, and the HTTP Request nodes that
   call the gateway in Main Reconciliation and Correction Settlement.
4. Configure Gemini and Slack with your own credentials. Set the Slack
   interactivity URL to `https://<n8n-host>/webhook-waiting-slack`, and choose
   your approvals channel in the Slack node. Use an n8n editor account only
   for trusted operators. The OCR expressions read a service address from the
   n8n environment.
5. Reselect the audit workflow and global error workflow using their IDs on
   this instance. Publish the gateway, main, correction and sweeper workflows.
   The optional extraction benchmark can stay inactive. See the
   [workflow wiring notes](IMPLEMENTATION_PLAN.md#import--wiring-per-instance-manual-steps).

## Smoke-test the hosted release

- Open `https://<api-host>/api/health` and confirm the database reports healthy.
- Sign in on Vercel with a console role and upload a synthetic invoice PDF.
  Open the invoice in the review queue and confirm the PDF is retrievable.
- Exercise a clean match, a flagged correction, and a replay. Confirm one
  simulated settlement for the replay and no settlement for an unresolved
  mismatch. Restart the API and confirm you can reopen the PDF.
- Run the gateway regression against the hosted n8n origin with
  `SECRET` set to the webhook secret and `MOCK_GATEWAY_URL` set to the
  `/webhook/mock-gateway/payouts` URL.

## Document storage

The Render API stores PDFs on its attached disk. n8n fetches PDFs through
signed URLs, and reviewers open them through the authenticated source API.
Signed URLs are persistent bearer links so an invoice remains readable after
a delayed review. Keep them private and retain the same signing key across
deployments. Use synthetic data for a publicly shared portfolio instance.

Docker Compose remains available for local development with the same-origin
console and its existing fixture service.
