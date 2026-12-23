FROM node:22.24.0-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75 AS base

WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS production-deps
RUN npm ci --omit=dev

FROM base AS builder
RUN npm ci

COPY . .

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_STANDALONE=false
RUN --mount=type=cache,target=/app/.next/cache npm run build

# Usar la misma versión de Alpine y musl que las dependencias nativas.
FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS alpine

# Conservar los parches y la configuración de Alpine al desactivar solo wget.
FROM alpine AS busybox-build
ADD --checksum=sha256:d8cef8fcaf10ce4c3f1138b020a4bd9de9ef8dc8adcefceff1f98f9edda28e65 \
    https://codeload.github.com/alpinelinux/aports/tar.gz/6886ccb041fe43c9cf0f1a76ad3d9a1f2a24785c /tmp/aports.tar.gz
WORKDIR /ports/main/busybox
RUN apk add --no-cache alpine-sdk linux-headers openssl-dev perl utmps-dev utmps-static \
    && tar -xzf /tmp/aports.tar.gz --strip-components=3 -C . \
        aports-6886ccb041fe43c9cf0f1a76ad3d9a1f2a24785c/main/busybox \
    && abuild -F fetch verify unpack prepare \
    && cd src/build-dynamic \
    && sed 's/^CONFIG_WGET=y$/# CONFIG_WGET is not set/' ../busyboxconfig > .config \
    && make -C ../busybox-1.37.0 O="$PWD" oldconfig </dev/null \
    && make -j4 CONFIG_EXTRA_CFLAGS="$(pkg-config --cflags --static libutmps)" \
        CONFIG_EXTRA_LDLIBS="$(pkg-config --libs --static libutmps)" \
    && install -m755 busybox /tmp/busybox

FROM alpine AS runtime-os
RUN apk upgrade --no-cache \
    && apk add --no-cache 'busybox=1.37.0-r35' ca-certificates libstdc++ postgresql16-client tzdata utmps-libs \
    && addgroup -g 1000 node \
    && adduser -D -u 1000 -G node node
COPY --from=busybox-build /tmp/busybox /bin/busybox
RUN rm -f /usr/bin/wget \
    && busybox --list-path > /etc/busybox-paths.d/busybox

# Copiar el sistema final sin publicar las capas que contenían el wget original.
FROM scratch AS runner
COPY --from=runtime-os / /

WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENV PG_SSL_CA=/etc/ssl/certs/rds-global-bundle.pem

COPY --from=base /usr/local/bin/node /usr/local/bin/node

ADD --chmod=0644 --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
    https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem

COPY package.json ./
COPY --from=production-deps /app/node_modules ./node_modules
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
COPY --from=builder /app/scripts/control-recovery.js ./scripts/control-recovery.js
COPY --from=builder /app/scripts/recovery-snapshot.js ./scripts/recovery-snapshot.js

# Next.js escribe en .next/cache durante la ejecución; las dependencias y el
# código solo requieren lectura y no necesitan cambiar de propietario.
RUN mkdir -p /app/.next/cache /app/backups \
    && chown node:node /app/.next/cache /app/backups
USER node
RUN node -p "'Node.js ' + process.version + ', Next.js ' + require('next/package.json').version" \
    && node -e "require('sharp')" \
    && pg_dump --version && pg_restore --version \
    && test -s "$PG_SSL_CA" \
    && test -z "$(command -v wget)" \
    && test "$(busybox wget --help 2>&1 || true)" = "wget: applet not found"

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"

CMD ["node","node_modules/next/dist/bin/next","start"]
