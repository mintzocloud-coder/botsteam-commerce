#!/usr/bin/env bash
# Rollback drill (P8-05): shifts all traffic of a staging service to
# its previous revision, verifies /healthz, and prints the command
# that shifts it back. Run after at least two revisions exist.
#   ./scripts/rollback-staging.sh [storefront|api]
set -euo pipefail
REGION="asia-south1"
SERVICE="${1:-storefront}"
NAME="commerce-staging-${SERVICE}"

REVISIONS="$(gcloud run revisions list --service="$NAME" --region="$REGION" --format='value(metadata.name)' --sort-by='~metadata.creationTimestamp')"
CURRENT="$(echo "$REVISIONS" | sed -n '1p')"
PREVIOUS="$(echo "$REVISIONS" | sed -n '2p')"
if [ -z "$PREVIOUS" ]; then echo "only one revision exists — deploy twice before drilling a rollback"; exit 1; fi
echo "rolling ${NAME} back: ${CURRENT} -> ${PREVIOUS}"
gcloud run services update-traffic "$NAME" --region="$REGION" --to-revisions="${PREVIOUS}=100"
URL="$(gcloud run services describe "$NAME" --region="$REGION" --format='value(status.url)')"
if [ "$SERVICE" = "storefront" ]; then
  curl -s -o /dev/null -w 'healthz after rollback: %{http_code}\n' --max-time 30 "${URL}/healthz"
else
  curl -s -o /dev/null -w 'health after rollback: %{http_code}\n' --max-time 30 "${URL}/health"
fi
echo "to roll forward again: gcloud run services update-traffic ${NAME} --region=${REGION} --to-revisions=${CURRENT}=100"
