FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY api/package.json api/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY api/server.js ./
RUN apk add --no-cache su-exec
ENV UPLOAD_DIR=/var/data/uploads
CMD ["sh", "-c", "mkdir -p \"$UPLOAD_DIR\" && chown node:node \"$UPLOAD_DIR\" && exec su-exec node node server.js"]
