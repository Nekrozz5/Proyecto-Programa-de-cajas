#!/usr/bin/env bash
set -euo pipefail
export AWS_PROFILE=jairo-admin
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/aws-guard.sh"

TAG="${1:-}"
COMMIT="${2:-}"
REGION="us-east-2"
REPOSITORY="programa-cajas"
TARGET_ACCOUNT_ID=195920580707
REGISTRY="${TARGET_ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"
IMAGE="${REGISTRY}/${REPOSITORY}"

# Candidato de mantenimiento para la web v3.13.3. No incluye un build de la web.
RESTORE_TAG=restore-3.13.3-r2
prepare_restore() (
  set -euo pipefail
  local base=programa-cajas:v3.13.3 context
  docker info >/dev/null
  [[ $(docker image inspect "$base" --format '{{.Id}}') == sha256:6e8863e11d7d842c47ab0a582ce28afa54e9f5f5c8fb847d596fde092e82dcb4 ]] || {
    echo "La imagen base local difiere de v3.13.3 de ECR." >&2
    exit 1
  }
  context=$(mktemp -d)
  trap 'rm -rf -- "$context"' EXIT
  cd "$(dirname "${BASH_SOURCE[0]}")/.."
  local -a sources=(database/migraciones-tenant.js scripts/{backup-postgres,restore-postgres,control-recovery,recovery-snapshot,migrate-registered-tenants}.js)
  cp --parents "${sources[@]}" "$context/"
  docker build --pull=false --network=none --platform=linux/amd64 --provenance=false \
    -t "${REPOSITORY}:${RESTORE_TAG}" -f - "$context" <<'EOF'
FROM programa-cajas:v3.13.3
COPY --chmod=0644 scripts/ /app/scripts/
COPY --chmod=0644 database/migraciones-tenant.js /app/database/migraciones-tenant.js
EOF
  sha256sum "${sources[@]}" | docker run --rm -i --network none --read-only --cap-drop ALL \
    "${REPOSITORY}:${RESTORE_TAG}" sha256sum -c -
  docker run --rm --network none --read-only --cap-drop ALL "${REPOSITORY}:${RESTORE_TAG}" \
    node -e "require('./scripts/control-recovery'); require('./scripts/migrate-registered-tenants')"
)

if [[ $TAG == --prepare-restore && $# == 1 ]]; then
  prepare_restore
  exit 0
fi

if command -v aws >/dev/null 2>&1; then
  AWS_CLI="aws"
elif command -v aws.exe >/dev/null 2>&1; then
  AWS_CLI="aws.exe"
else
  echo "No se encontro AWS CLI. Instala aws en WSL o habilita aws.exe." >&2
  exit 1
fi

# Evita el helper de credenciales de Windows, que puede fallar desde WSL.
DOCKER_CONFIG_TMP="$(mktemp -d)"
trap 'rm -rf "$DOCKER_CONFIG_TMP"' EXIT
export DOCKER_CONFIG="$DOCKER_CONFIG_TMP"

if [[ ! "$TAG" =~ ^(v[0-9]+\.[0-9]+\.[0-9]+|build-[A-Za-z0-9._-]+)$ && ! ( $TAG == "$RESTORE_TAG" && $# == 1 ) ]]; then
  echo "Uso: $0 vMAJOR.MINOR.PATCH [commit] | --prepare-restore | $RESTORE_TAG" >&2
  exit 1
fi

reject_exported_credentials
CURRENT_ARN=$("$AWS_CLI" sts get-caller-identity --profile "$AWS_PROFILE" --region "$REGION" --query Arn --output text)
EXPECTED_ARN="arn:aws:iam::${TARGET_ACCOUNT_ID}:user/jairo-admin"
if [[ "$CURRENT_ARN" != "$EXPECTED_ARN" ]]; then
  echo "Identidad AWS incorrecta: se esperaba ${EXPECTED_ARN}, credenciales actuales ${CURRENT_ARN}." >&2
  exit 1
fi
docker info >/dev/null
"$AWS_CLI" ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY"

if [[ $TAG == "$RESTORE_TAG" ]]; then
  prepare_restore
else
  docker build -t "${REPOSITORY}:${TAG}" .
fi
docker tag "${REPOSITORY}:${TAG}" "${IMAGE}:${TAG}"
docker push "${IMAGE}:${TAG}"

if [[ -n "$COMMIT" ]]; then
  if [[ ! "$COMMIT" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "Commit invalido." >&2
    exit 1
  fi
  docker tag "${REPOSITORY}:${TAG}" "${IMAGE}:commit-${COMMIT}"
  docker push "${IMAGE}:commit-${COMMIT}"
fi

"$AWS_CLI" ecr describe-images \
  --repository-name "$REPOSITORY" \
  --image-ids "imageTag=${TAG}" \
  --region "$REGION"
