#!/usr/bin/env bash
# Staging deploy for the autonomous commerce platform (P8-01).
#
#   ./scripts/deploy-staging.sh
#
# Idempotent: every resource is created only if missing, and every
# deploy is a new Cloud Run revision (the previous revision stays
# available for the rollback drill in scripts/rollback-staging.sh).
#
# What it provisions (cheapest viable, per the master plan):
#   Cloud SQL  db-f1-micro, 10 GB SSD, asia-south1, automated
#              backups ON + point-in-time recovery ON (P8-05).
#              ~$11/month — the only recurring cost; Cloud Run
#              scales to zero and the smoke tests sit inside its
#              free tier. No live PSP, no supplier account, no
#              money movement: every money switch stays OFF.
#   Secrets    Secret Manager: the DB password, the composed
#              DATABASE_URL (unix-socket form) and CSRF_SECRET.
#              Values are generated here, never printed.
#   Services   commerce-staging-storefront + commerce-staging-api,
#              one image (Dockerfile), SERVICE env picks the
#              entry point. Migrations run first as a Cloud Run
#              Job (SERVICE=migrate) — no local proxy needed.
#
# Requires: gcloud authenticated to the project (harshalmuse),
# and the repo root as the working directory.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT="project-10b402f2-80b6-4e0a-930"
REGION="asia-south1"
INSTANCE="commerce-staging-db"
DB="commerce_staging"
DB_USER="commerce_app"
REPO="commerce-staging"
TAG="$(git rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M)"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/${REPO}/app:${TAG}"
CONN="${PROJECT}:${REGION}:${INSTANCE}"

gcloud config set project "$PROJECT" >/dev/null

# --- Artifact Registry repo (idempotent) ---
if ! gcloud artifacts repositories describe "$REPO" --location="$REGION" >/dev/null 2>&1; then
  gcloud artifacts repositories create "$REPO" --repository-format=docker --location="$REGION" --description="Autonomous commerce staging images"
fi

# --- Cloud SQL instance (idempotent) ---
if ! gcloud sql instances describe "$INSTANCE" >/dev/null 2>&1; then
  gcloud sql instances create "$INSTANCE" \
    --database-version=POSTGRES_16 \
    --edition=ENTERPRISE \
    --tier=db-f1-micro \
    --region="$REGION" \
    --storage-size=10GB --storage-type=SSD \
    --backup --enable-point-in-time-recovery --retained-backups-count=7 \
    --availability-type=ZONAL
fi

# --- Database + user (idempotent) ---
if ! gcloud sql databases describe "$DB" --instance="$INSTANCE" >/dev/null 2>&1; then
  gcloud sql databases create "$DB" --instance="$INSTANCE"
fi
if ! gcloud sql users list --instance="$INSTANCE" --filter="name=${DB_USER}" --format="value(name)" | grep -q "$DB_USER"; then
  DB_PASSWORD="$(openssl rand -hex 24)"
  gcloud sql users create "$DB_USER" --instance="$INSTANCE" --password="$DB_PASSWORD"
  printf '%s' "$DB_PASSWORD" | gcloud secrets create commerce-staging-db-password --data-file=- >/dev/null
else
  DB_PASSWORD="$(gcloud secrets versions access latest --secret=commerce-staging-db-password)"
fi

# --- Secrets: DATABASE_URL (unix socket) + CSRF_SECRET (idempotent) ---
DATABASE_URL="postgres://${DB_USER}:${DB_PASSWORD}@/${DB}?host=/cloudsql/${CONN}"
if ! gcloud secrets describe commerce-staging-database-url >/dev/null 2>&1; then
  printf '%s' "$DATABASE_URL" | gcloud secrets create commerce-staging-database-url --data-file=- >/dev/null
else
  printf '%s' "$DATABASE_URL" | gcloud secrets versions add commerce-staging-database-url --data-file=- >/dev/null
fi
if ! gcloud secrets describe commerce-staging-csrf-secret >/dev/null 2>&1; then
  openssl rand -hex 32 | gcloud secrets create commerce-staging-csrf-secret --data-file=- >/dev/null
fi

# --- Build once, deploy twice ---
gcloud builds submit --tag "$IMAGE" --quiet .

# --- Migrations as a Cloud Run Job (runs scripts/migrate.mjs) ---
if ! gcloud run jobs describe commerce-staging-migrate --region="$REGION" >/dev/null 2>&1; then
  gcloud run jobs create commerce-staging-migrate \
    --image="$IMAGE" --region="$REGION" \
    --set-env-vars="SERVICE=migrate,NODE_ENV=production" \
    --update-secrets="DATABASE_URL=commerce-staging-database-url:latest" \
    --add-cloudsql-instances="$CONN" \
    --max-retries=0 --task-timeout=10m
fi
gcloud run jobs execute commerce-staging-migrate --region="$REGION" --wait

# --- The two services ---
for SERVICE in storefront api; do
  SECRETS="DATABASE_URL=commerce-staging-database-url:latest"
  if [ "$SERVICE" = "storefront" ]; then
    SECRETS="$SECRETS,CSRF_SECRET=commerce-staging-csrf-secret:latest"
  fi
  gcloud run deploy "commerce-staging-${SERVICE}" \
    --image="$IMAGE" --region="$REGION" \
    --set-env-vars="SERVICE=${SERVICE},NODE_ENV=production" \
    --update-secrets="$SECRETS" \
    --add-cloudsql-instances="$CONN" \
    --allow-unauthenticated \
    --min-instances=0 --max-instances=2 --memory=512Mi --cpu=1 --timeout=60s
done

echo "storefront: $(gcloud run services describe commerce-staging-storefront --region="$REGION" --format='value(status.url)')"
echo "api:        $(gcloud run services describe commerce-staging-api --region="$REGION" --format='value(status.url)')"
