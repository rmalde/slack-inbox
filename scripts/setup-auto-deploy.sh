#!/bin/bash
# Sets up auto deploy (safe to rerun): the slack-inbox-deployer job, its clock,
# and the one grant it needs. Reuses the task system's release identities, so
# the project's deny policies stay as they are.
set -euo pipefail

P=ronak-personal-secrets
R=us-west1
JOB=slack-inbox-deployer
SA=$P.iam.gserviceaccount.com
SCRIPT=$(cat "$(dirname "$0")/auto-deploy-job.sh")
case $SCRIPT in *'~'*) echo "auto-deploy-job.sh can't contain a tilde"; exit 1;; esac

# The build's identity may swap the image on this service.
gcloud run services add-iam-policy-binding slack-inbox --project=$P --region=$R \
  --member="serviceAccount:task-cloud-release@$SA" --role="projects/$P/roles/taskFleetImageRelease" >/dev/null

gcloud run jobs deploy $JOB --project=$P --region=$R \
  --image=gcr.io/google.com/cloudsdktool/google-cloud-cli:slim \
  --service-account="task-ci-collector@$SA" \
  --tasks=1 --max-retries=0 --task-timeout=120 --cpu=1 --memory=512Mi \
  --command=bash --args="^~^-c~$SCRIPT"

gcloud run jobs add-iam-policy-binding $JOB --project=$P --region=$R \
  --member="serviceAccount:task-ci-clock@$SA" --role=roles/run.invoker >/dev/null

VERB=create
gcloud scheduler jobs describe $JOB --project=$P --location=$R >/dev/null 2>&1 && VERB=update
gcloud scheduler jobs $VERB http $JOB --project=$P --location=$R \
  --schedule='*/5 * * * *' --http-method=POST \
  --uri="https://run.googleapis.com/v2/projects/$P/locations/$R/jobs/$JOB:run" \
  --oauth-service-account-email="task-ci-clock@$SA" >/dev/null
echo "auto deploy is on"
