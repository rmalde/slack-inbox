#!/bin/bash
# Build the image with Cloud Build and deploy the slack-inbox Cloud Run service.
# Exactly one always-on instance (manual scaling, CPU always allocated): it
# holds the Slack Socket Mode connection and is the inbox's only writer. Use the
# service-level --scaling, not --min-instances: a revision-level minimum keeps
# every old revision's instance running too, each with its own socket and store.
set -euo pipefail

P=ronak-personal-secrets
R=us-west1
SA_DOMAIN=$P.iam.gserviceaccount.com
RUNTIME_SA=personal-tasks-owner@$SA_DOMAIN
SQL=$P:$R:personal-tasks-postgres
SERVICE=slack-inbox
URL=https://$SERVICE-816940909309.$R.run.app
SHA=$(git rev-parse --short=12 HEAD)
IMAGE=$R-docker.pkg.dev/$P/personal-tasks/slack-inbox:$SHA

cd "$(dirname "$0")/.."
[ -z "$(git status --porcelain)" ] || { echo "Commit first: the image is tagged with HEAD."; exit 1; }

# The project's deny policy blocks the default build account; build as the release identity.
gcloud builds submit . --project=$P --region=$R --config=cloudbuild.yaml \
  --substitutions="_IMAGE=$IMAGE,_SHA=$SHA" \
  --service-account="projects/$P/serviceAccounts/task-cloud-release@$SA_DOMAIN" \
  --gcs-source-staging-dir="gs://$P-task-releases/source/slack-inbox"

DIGEST=$(gcloud artifacts docker images describe "$IMAGE" --project=$P --format='value(image_summary.digest)')

# Forward every Slack message to the task system's api service once its bridge
# token exists (the task system then stops polling Slack itself).
FORWARD_ENV=""; FORWARD_SECRET=""
if gcloud secrets describe slack-inbox-tasks-forward-token --project=$P >/dev/null 2>&1; then
  FORWARD_ENV="|TASKS_FORWARD_URL=${TASKS_FORWARD_URL:-https://personal-tasks-api-5oc7vjpicq-uw.a.run.app}"
  FORWARD_SECRET=",TASKS_FORWARD_TOKEN=slack-inbox-tasks-forward-token:latest"
fi

gcloud run deploy $SERVICE --project=$P --region=$R \
  --image="${IMAGE%:*}@$DIGEST" \
  --service-account=$RUNTIME_SA \
  --iap --no-allow-unauthenticated \
  --update-labels="commit=$SHA" \
  --scaling=1 --no-cpu-throttling \
  --cpu=1 --memory=1Gi --concurrency=200 --timeout=3600 \
  --add-cloudsql-instances=$SQL \
  --set-env-vars="^|^IAP_AUDIENCE=/projects/816940909309/locations/$R/services/$SERVICE|INBOX_ORIGINS=$URL|INBOX_ALLOWED_EMAILS=ronak@trajectory.ai,$RUNTIME_SA|ARCHIVE_ORIGIN=https://personal-tasks-archive-5oc7vjpicq-uw.a.run.app|ARCHIVE_DEVICE_ID=device-slack-cloud|TASK_OWNER_URL=https://personal-tasks-owner-5oc7vjpicq-uw.a.run.app$FORWARD_ENV" \
  --set-secrets="DATABASE_URL=slack-inbox-database-url:latest,SLACK_USER_TOKEN=slack-inbox-user-token:latest,SLACK_APP_TOKEN=slack-inbox-app-token:latest,VAPID_KEYS=slack-inbox-vapid-keys:latest,ARCHIVE_DEVICE_KEY=slack-inbox-archive-device-key:latest,OPENROUTER_API_KEY=OPENROUTER_API_KEY:latest$FORWARD_SECRET"

echo "Deployed $URL ($DIGEST)"
