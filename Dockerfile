FROM node:22-bookworm-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_STANDALONE=false
RUN npm run build

FROM node:22-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENV PG_SSL_CA=/etc/ssl/certs/rds-global-bundle.pem

ADD https://www.postgresql.org/media/keys/ACCC4CF8.asc /etc/apt/keyrings/postgresql.asc
RUN chmod 0644 /etc/apt/keyrings/postgresql.asc \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && printf '%s\n' 'deb [signed-by=/etc/apt/keyrings/postgresql.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main' \
        > /etc/apt/sources.list.d/postgresql.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client-16 \
    && rm -rf /var/lib/apt/lists/*

ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
RUN chmod 0644 /etc/ssl/certs/rds-global-bundle.pem

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/next.config.js ./next.config.js
COPY --from=builder /app/database ./database
COPY --from=builder /app/server ./server
COPY --from=builder /app/scripts/bootstrap-tenant.js ./scripts/bootstrap-tenant.js
COPY --from=builder /app/scripts/bootstrap-tenant-migration.js ./scripts/bootstrap-tenant-migration.js
COPY --from=builder /app/scripts/migrate-registered-tenants.js ./scripts/migrate-registered-tenants.js
COPY --from=builder /app/scripts/backup-postgres.js ./scripts/backup-postgres.js
COPY --from=builder /app/scripts/restore-postgres.js ./scripts/restore-postgres.js

# Next.js escribe en .next/cache durante la ejecución; las dependencias y el
# código solo requieren lectura y no necesitan cambiar de propietario.
RUN mkdir -p /app/.next/cache /app/backups \
    && chown -R node:node /app/.next /app/backups
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"

CMD ["node","node_modules/next/dist/bin/next","start"]
