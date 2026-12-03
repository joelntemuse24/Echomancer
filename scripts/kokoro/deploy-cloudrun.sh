#!/usr/bin/env bash
# Build and deploy the portable Kokoro image to Cloud Run.
#
# This script does not run unless APPLY=1. A normal invocation prints the
# commands and exits. It does not touch Modal, and it does not change the
# take-home worker's env.
#
#   PROJECT=my-project \
#   REGION=europe-west1 \
#   AR_REPO=echomancer \
#   SERVICE=echomancer-kokoro \
#   APPLY=1 \
#   bash scripts/kokoro/deploy-cloudrun.sh
#
# Weights stay out of git. Either:
#   WEIGHTS_TAR=/secure/kokoro-weights.tar.gz   baked via BuildKit secret, or
#   the runtime mounts a private bucket (GCS_BUCKET=...) at /opt/kokoro/models.
# See docs/kokoro-cloudrun.md for the archive layout, the bearer secret, and
# the budget alert.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PROJECT="${PROJECT:-}"
REGION="${REGION:-europe-west1}"
AR_REPO="${AR_REPO:-echomancer}"
SERVICE="${SERVICE:-echomancer-kokoro}"
IMAGE_NAME="${IMAGE_NAME:-kokoro}"
CPU="${CPU:-8}"
MEMORY="${MEMORY:-16Gi}"
CONCURRENCY="${CONCURRENCY:-8}"
MIN_INSTANCES="${MIN_INSTANCES:-0}"
MAX_INSTANCES="${MAX_INSTANCES:-16}"
TIMEOUT="${TIMEOUT:-300}"
TOKEN_SECRET="${TOKEN_SECRET:-kokoro-token}"
GCS_BUCKET="${GCS_BUCKET:-}"
WEIGHTS_TAR="${WEIGHTS_TAR:-}"
TAG="${TAG:-$(date -u +%Y%m%d%H%M%S)}"

if [[ -z "$PROJECT" ]]; then
  echo "Set PROJECT to the Google Cloud project id." >&2
  exit 2
fi

IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/${AR_REPO}/${IMAGE_NAME}:${TAG}"

BUILD=(docker build -f "$ROOT/workers/kokoro/Dockerfile" -t "$IMAGE" "$ROOT")
if [[ -n "$WEIGHTS_TAR" ]]; then
  BUILD=(docker build -f "$ROOT/workers/kokoro/Dockerfile" \
    --secret "id=kokoro_weights,src=${WEIGHTS_TAR}" \
    -t "$IMAGE" "$ROOT")
fi

DEPLOY=(
  gcloud run deploy "$SERVICE"
  --project "$PROJECT"
  --region "$REGION"
  --image "$IMAGE"
  --execution-environment gen2
  --no-cpu-throttling
  --cpu-boost
  --cpu "$CPU"
  --memory "$MEMORY"
  --concurrency "$CONCURRENCY"
  --min-instances "$MIN_INSTANCES"
  --max-instances "$MAX_INSTANCES"
  --timeout "$TIMEOUT"
  --port 8080
  --allow-unauthenticated
  --set-env-vars "KOKORO_CONCURRENCY=${CONCURRENCY},KOKORO_ONNX_THREADS=1,KOKORO_ORT_SESSIONS=${CONCURRENCY},KOKORO_SERVE=dedicated"
  --set-secrets "KOKORO_TOKEN=${TOKEN_SECRET}:latest"
  --startup-probe "httpGet.path=/health,httpGet.port=8080,timeoutSeconds=4,periodSeconds=5,failureThreshold=48"
)

if [[ -n "$GCS_BUCKET" ]]; then
  DEPLOY+=(
    --add-volume "name=kokoro-models,type=cloud-storage,bucket=${GCS_BUCKET}"
    --add-volume-mount "volume=kokoro-models,mount-path=/opt/kokoro/models"
  )
fi

echo "Image:    $IMAGE"
echo "Service:  $SERVICE  region=$REGION  cpu=$CPU  memory=$MEMORY"
echo "Scale:    min=$MIN_INSTANCES max=$MAX_INSTANCES concurrency=$CONCURRENCY (instance-based, idle = 0)"
echo "Auth:     app bearer from Secret Manager secret ${TOKEN_SECRET} (platform invoker is public; the app rejects a missing bearer)"
echo
printf ' +'; printf ' %q' "${BUILD[@]}"; echo
echo " + gcloud auth configure-docker ${REGION}-docker.pkg.dev --quiet"
echo " + docker push $IMAGE"
printf ' +'; printf ' %q' "${DEPLOY[@]}"; echo
echo
echo "Budget alert (run once, with the billing account id):"
echo "  gcloud billing budgets create \\"
echo "    --billing-account=BILLING_ACCOUNT \\"
echo "    --display-name='Echomancer Kokoro Cloud Run' \\"
echo "    --budget-amount=50EUR \\"
echo "    --filter-services=services/run.googleapis.com \\"
echo "    --threshold-rule=percent=50 \\"
echo "    --threshold-rule=percent=90 \\"
echo "    --threshold-rule=percent=100"

if [[ "${APPLY:-}" != "1" ]]; then
  echo
  echo "Dry run. Re-invoke with APPLY=1 to build, push, and deploy."
  exit 0
fi

gcloud artifacts repositories describe "$AR_REPO" \
  --project "$PROJECT" --location "$REGION" >/dev/null 2>&1 \
  || gcloud artifacts repositories create "$AR_REPO" \
    --project "$PROJECT" --location "$REGION" --repository-format docker \
    --description "Echomancer images"

"${BUILD[@]}"
gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet
docker push "$IMAGE"
"${DEPLOY[@]}"

echo
echo "Deployed. Point the worker at this URL only when you are ready:"
echo "  KOKORO_PRIMARY_URL=$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)')"
echo "Leave DREW_URL / SOWELL_URL / GEORGE_URL / HEART_URL on the current hosts; they are the spillover."
