ARG N8N_VERSION=2.49.9
FROM docker.n8n.io/n8nio/n8n:${N8N_VERSION}
COPY --chown=node:node workflows/*.json /opt/invoice-workflows/
