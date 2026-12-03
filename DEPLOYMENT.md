# Deploy the invoice reconciliation platform

The React console is a static Vite build on Vercel. The browser calls the
Express API on Render directly, including PDF uploads. Render also hosts n8n,
private OCR, PostgreSQL, and a private Redis-compatible Key Value instance.
The mock gateway records simulated settlements.

## Create the services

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

## Initialize PostgreSQL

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
  for migration in db/0[1-7]_*.sql; do
    psql "$RENDER_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$migration"
  done
)
unset RENDER_DATABASE_URL CONSOLE_DB_PASSWORD FINANCE_DB_PASSWORD
```

Remove the temporary database allowlist entry afterward. The Render API's
database health check may fail until the console role has been created. If
Render reports a failed initial deploy, redeploy the API after the migrations
succeed.

## Wire n8n

1. Create the n8n owner account. Import **Audit Logger**, **Mock Gateway**,
   **Main Reconciliation**, **Global Error Handler**, **Correction Settlement**,
   and **Stale HITL Sweeper** from `workflows/`.
2. Reselect the **Finance Ops DB** credential with the Render internal
   PostgreSQL host, database `finance_ops`, and the
   `n8n_finance_worker` role from the migration step. Use the Render Key Value
   **internal URL** to configure the Redis credential's host, port and password
   (leave the password blank if internal authentication is disabled).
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
