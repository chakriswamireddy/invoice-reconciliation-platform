FROM node:22-alpine AS console-build
WORKDIR /console
COPY console/package.json console/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY console/ ./
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY api/package.json api/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY api/server.js ./
COPY --from=console-build /console/dist ./console-dist
ENV CONSOLE_DIST=/app/console-dist
ENV CONSOLE_PORT=3210
EXPOSE 3210
CMD ["node", "server.js"]
