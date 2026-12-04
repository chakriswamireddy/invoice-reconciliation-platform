#!/usr/bin/env bash
set -euo pipefail
umask 077

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
env_file=.env.neon
export PGHOST="${1:-ep-patient-resonance-anmxfgxi.c-6.us-east-1.aws.neon.tech}"
export PGUSER="${2:-neondb_owner}"
export PGPORT=5432 PGSSLMODE=require PGCHANNELBINDING=require PGCONNECT_TIMEOUT=10

if [[ ! $PGHOST =~ ^[a-zA-Z0-9.-]+$ || $PGHOST == *-pooler.* ]]; then
  echo 'Use the direct Neon hostname without a URL or the -pooler suffix.' >&2
  exit 1
fi

for tool in psql openssl; do
  command -v "$tool" >/dev/null || { echo "Install $tool and rerun this command." >&2; exit 1; }
done

read -rsp "Neon password for $PGUSER: " PGPASSWORD
echo
export PGPASSWORD
psql -X -v ON_ERROR_STOP=1 -d neondb -qAtc 'SELECT current_database();' >/dev/null

get_setting() {
  sed -n "s/^$1=//p" "$env_file"
}

if [[ ! -e $env_file ]]; then
  console_password="$(openssl rand -hex 24)"
  finance_password="$(openssl rand -hex 24)"
  n8n_password="$(openssl rand -hex 24)"
  (
    set -o noclobber
    cat > "$env_file" <<CONFIG
NEON_CONSOLE_DATABASE_URL=postgresql://console_api:$console_password@$PGHOST/finance_ops?sslmode=verify-full
NEON_N8N_HOST=$PGHOST
NEON_N8N_USER=invoice_n8n
NEON_N8N_PASSWORD=$n8n_password
FINANCE_DB_PASSWORD=$finance_password
CONSOLE_DB_PASSWORD=$console_password
SOURCE_SIGNING_KEY=$(openssl rand -hex 32)
CONFIG
  )
fi

if [[ $(get_setting NEON_N8N_HOST) != "$PGHOST" ]]; then
  echo "Existing $env_file belongs to another Neon host. Use that host or move the file before setting up a new project." >&2
  exit 1
fi

export CONSOLE_DB_USER=console_api FINANCE_DB_USER=n8n_finance_worker
export CONSOLE_DB_PASSWORD="$(get_setting CONSOLE_DB_PASSWORD)"
export FINANCE_DB_PASSWORD="$(get_setting FINANCE_DB_PASSWORD)"
export NEON_N8N_PASSWORD="$(get_setting NEON_N8N_PASSWORD)"
if [[ -z $CONSOLE_DB_PASSWORD || -z $FINANCE_DB_PASSWORD || -z $NEON_N8N_PASSWORD ]]; then
  echo "Required role passwords are missing from $env_file." >&2
  exit 1
fi

{
  cat <<'SQL'
SELECT 'CREATE DATABASE n8n'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'n8n')\gexec
\getenv n8n_password NEON_N8N_PASSWORD
SELECT format('CREATE ROLE invoice_n8n WITH LOGIN PASSWORD %L', :'n8n_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'invoice_n8n')\gexec
GRANT CONNECT ON DATABASE n8n TO invoice_n8n;
\c n8n
GRANT USAGE, CREATE ON SCHEMA public TO invoice_n8n;
SQL

  cat db/01_schema.sql
  # The first migration connects to finance_ops. Keep that connection open.
  for migration in db/0[2-9]_*.sql db/10_*.sql; do
    sed '/^\\c finance_ops[[:space:]]*$/d' "$migration"
  done
} | psql -X -v ON_ERROR_STOP=1 -d neondb -f -

PGPASSWORD="$CONSOLE_DB_PASSWORD" psql -X -v ON_ERROR_STOP=1 -U console_api -d finance_ops \
  -qc 'SELECT 1 FROM v_invoice_review_queue LIMIT 0; SELECT pdf FROM console_uploads LIMIT 0;' >/dev/null
PGPASSWORD="$FINANCE_DB_PASSWORD" psql -X -v ON_ERROR_STOP=1 -U n8n_finance_worker -d finance_ops \
  -qc 'SELECT 1 FROM purchase_orders LIMIT 0;' >/dev/null
PGPASSWORD="$NEON_N8N_PASSWORD" psql -X -v ON_ERROR_STOP=1 -U invoice_n8n -d n8n \
  -qAtc "SELECT has_schema_privilege(current_user, 'public', 'CREATE');" | grep -qx t

printf '\nNeon is ready. Runtime credentials are in %s (ignored by Git).\n' "$env_file"
