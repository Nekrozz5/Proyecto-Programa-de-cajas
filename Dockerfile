FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS base

FROM base AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_STANDALONE=false
RUN npm run build

FROM base AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENV PG_SSL_CA=/etc/ssl/certs/rds-global-bundle.pem

ADD --chmod=0644 --checksum=sha256:0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76 \
    https://www.postgresql.org/media/keys/ACCC4CF8.asc /etc/apt/keyrings/postgresql.asc
# La excepción de caducidad solo aplica al índice histórico de seguridad.
RUN snapshot=20261213T000000Z \
    && keyring=/usr/share/keyrings/debian-archive-keyring.gpg \
    && rm /etc/apt/sources.list.d/debian.sources \
    && printf '%s\n' \
        "deb [signed-by=$keyring] http://snapshot.debian.org/archive/debian/$snapshot/ bookworm main" \
        "deb [signed-by=$keyring] http://snapshot.debian.org/archive/debian/$snapshot/ bookworm-updates main" \
        "deb [signed-by=$keyring check-valid-until=no] http://snapshot.debian.org/archive/debian-security/$snapshot/ bookworm-security main" \
        > /etc/apt/sources.list.d/debian.list \
    && apt-get -o APT::Update::Error-Mode=any update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && printf '%s\n' 'deb [signed-by=/etc/apt/keyrings/postgresql.asc] https://apt-archive.postgresql.org/pub/repos/apt bookworm-pgdg-archive main' \
        > /etc/apt/sources.list.d/postgresql.list \
    && printf '%s\n' 'Package: *' 'Pin: origin "apt-archive.postgresql.org"' 'Pin-Priority: 1' \
        > /etc/apt/preferences.d/postgresql \
    && apt-get -o APT::Update::Error-Mode=any update \
    && apt-get install -y --no-install-recommends \
        postgresql-client-16=16.16-1.pgdg12+1 \
        postgresql-client-common=297.pgdg12+1 \
        libpq5=19.0-2.pgdg12+1 \
    && rm -rf /var/lib/apt/lists/*

ADD --chmod=0644 --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
    https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force \
    && node -p "'Node.js ' + process.version + ', Next.js ' + require('next/package.json').version" \
    && npm --version \
    && dpkg-query -W ca-certificates postgresql-client-16 postgresql-client-common libpq5 \
    && sha256sum /etc/apt/keyrings/postgresql.asc /etc/ssl/certs/rds-global-bundle.pem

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
