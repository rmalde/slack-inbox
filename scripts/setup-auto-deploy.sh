#!/bin/bash
# One-time setup (safe to rerun): a Cloud Run job that clones main and runs
# scripts/auto-deploy.sh as the existing release identity, and its clock.
set -euo pipefail

P=ronak-personal-secrets
R=us-west1
JOB=slack-inbox-deployer
CLOCK_SA=${CLOCK_SA:?set CLOCK_SA to the service account the scheduler runs as}

gcloud run jobs deploy $JOB --project=$P --region=$R \
  --image=gcr.io/google.com/cloudsdktool/google-cloud-cli:slim \
  --service-account=task-cloud-release@$P.iam.gserviceaccount.com \
  --tasks=1 --max-retries=0 --task-timeout=1800 --cpu=1 --memory=1Gi \
  --command=bash \
  --args='^|^-c|git clone -q --depth 1 --branch main https://github.com/rmalde/slack-inbox /tmp/src && exec bash /tmp/src/scripts/auto-deploy.sh'

gcloud run jobs add-iam-policy-binding $JOB --project=$P --region=$R \
  --member="serviceAccount:$CLOCK_SA" --role=roles/run.invoker >/dev/null

VERB=create
gcloud scheduler jobs describe $JOB --project=$P --location=$R >/dev/null 2>&1 && VERB=update
gcloud scheduler jobs $VERB http $JOB --project=$P --location=$R \
  --schedule='*/5 * * * *' --http-method=POST \
  --uri="https://run.googleapis.com/v2/projects/$P/locations/$R/jobs/$JOB:run" \
  --oauth-service-account-email="$CLOCK_SA"
