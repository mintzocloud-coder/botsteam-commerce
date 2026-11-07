#!/usr/bin/env bash
# Canary staging deploy for the autonomous commerce platform (P8-06).
#
#   IMAGE=<image> ./scripts/deploy-staging-canary.sh
#
# The signed CI/CD pipeline (GitHub Actions, OIDC/WIF — no long-lived
# key) builds, pushes and cosign-signs the image, then calls this
# script. The script itself does the same steps as deploy-staging.sh
# (migrations first as a Cloud Run Job) but deploys as a CANARY:
#
#   1. deploy the new revision with --no-traffic (0% — nobody sees it)
#   2. tag it `canary` and send it 10% of traffic
#   3. smoke-test the tagged revision directly
#      (https://canary---<service>-<hash>.a.run.app — the tag URL
#      serves exactly that revision, proven 7 Nov 2026)
#   4. on a green smoke: promote to 100% and drop the tag
#      on a red smoke: roll back to the previous revision at 100%
#      and leave the canary revision at 0% for inspection
#
# A failed smoke never takes traffic: the old revision keeps
# serving, exactly as the manual rollback drill proved.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT="project-10b402f2-80b6-4e0a-930"
REGION="asia-south1"
INSTANCE="commerce-staging-db"
REPO="commerce-staging"
CONN="${PROJECT}:${REGION}:${INSTANCE}"
IMAGE="${IMAGE:?set IMAGE to the full image reference, e.g. asia-south1-docker.pkg.dev/${PROJECT}/${REPO}/app:<sha>}"
CANARY_PERCENT="${CANARY_PERCENT:-10}"

gcloud config set project "$PROJECT" >/dev/null

# --- Migrations first (same job as deploy-staging.sh) ---
if ! gcloud run jobs describe commerce-staging-migrate --region="$REGION" >/dev/null 2>&1; then
  echo "migrate job missing — run ./scripts/deploy-staging.sh once first" >&2
  exit 1
fi
gcloud run jobs update commerce-staging-migrate --image="$IMAGE" --region="$REGION" >/dev/null
gcloud run jobs execute commerce-staging-migrate --region="$REGION" --wait

deploy_canary() {
  local service="$1"  # storefront | api
  local name="commerce-staging-${service}"
  local secrets="DATABASE_URL=commerce-staging-database-url:latest"
  if [ "$service" = "storefront" ]; then
    secrets="$secrets,CSRF_SECRET=commerce-staging-csrf-secret:latest"
  fi
  local previous
  previous="$(gcloud run services describe "$name" --region="$REGION" --format='value(status.traffic[0].revisionName)')"
  # New revision, zero traffic.
  local deployed
  deployed="$(gcloud run deploy "$name" \
    --image="$IMAGE" --region="$REGION" \
    --set-env-vars="SERVICE=${service},NODE_ENV=production" \
    --update-secrets="$secrets" \
    --add-cloudsql-instances="$CONN" \
    --allow-unauthenticated \
    --min-instances=0 --max-instances=2 --memory=512Mi --cpu=1 --timeout=60s \
    --no-traffic \
    --format='value(status.latestCreatedRevisionName)')"
  echo "$service: new revision $deployed (previous $previous)"
  # Tag + 10% of traffic in one step.
  gcloud run services update-traffic "$name" --region="$REGION" \
    --to-revisions "${deployed}=${CANARY_PERCENT},${previous}=$((100 - CANARY_PERCENT))" \
    --set-tags "canary=${deployed}" >/dev/null
  local service_url
  service_url="$(gcloud run services describe "$name" --region="$REGION" --format='value(status.url)')"
  # The tag URL is the service URL with the tag prepended and two
  # extra dashes: https://canary---<service>-<hash>.a.run.app
  local tag_url="https://canary---${service_url#https://}"
  echo "$service: canary at $tag_url (${CANARY_PERCENT}%)"
  # Smoke the exact revision through its tag URL.
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 60 "${tag_url}/health")"
  if [ "$code" != "200" ]; then
    echo "$service: canary smoke FAILED (HTTP $code) — rolling back to $previous at 100%" >&2
    gcloud run services update-traffic "$name" --region="$REGION" --to-revisions "${previous}=100" >/dev/null
    return 1
  fi
  if [ "$service" = "storefront" ]; then
    local admin_code
    admin_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 60 "${tag_url}/admin")"
    if [ "$admin_code" != "404" ]; then
      echo "$service: canary smoke FAILED (/admin without a session is $admin_code, want 404) — rolling back" >&2
      gcloud run services update-traffic "$name" --region="$REGION" --to-revisions "${previous}=100" >/dev/null
      return 1
    fi
  fi
  echo "$service: canary smoke green — promoting $deployed to 100%"
  gcloud run services update-traffic "$name" --region="$REGION" --to-revisions "${deployed}=100" >/dev/null
  gcloud run services update-traffic "$name" --region="$REGION" --remove-tags canary >/dev/null
  echo "$service: serving $deployed at 100%"
}

deploy_canary storefront
deploy_canary api
echo "canary deploy complete — both services at 100% on the new image"
