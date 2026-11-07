#!/usr/bin/env bash
# Staging smoke test (P8-01/03): proves the deployed services answer
# correctly, without a store, a session or any money movement.
#   ./scripts/smoke-staging.sh [storefront-url] [api-url]
# Exits non-zero on the first failed check.
set -euo pipefail

REGION="asia-south1"
STOREFRONT="${1:-$(gcloud run services describe commerce-staging-storefront --region="$REGION" --format='value(status.url)')}"
API="${2:-$(gcloud run services describe commerce-staging-api --region="$REGION" --format='value(status.url)')}"

check() { # check <name> <expected-status> <url>
  local got
  got="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$3")"
  if [ "$got" = "$2" ]; then echo "ok   $1 ($got)"; else echo "FAIL $1: want $2, got $got ($3)"; exit 1; fi
}

check "storefront /healthz (live + DB up)" 200 "${STOREFRONT}/healthz"
check "storefront /admin without a session is the generic 404" 404 "${STOREFRONT}/admin"
check "api /health" 200 "${API}/health"
echo "smoke: all green"
