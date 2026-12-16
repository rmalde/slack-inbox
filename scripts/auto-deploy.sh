#!/bin/bash
# Deploys main when it is ahead of what is running. The Cloud Run job
# slack-inbox-deployer runs this from a fresh clone of main every few minutes
# (scripts/setup-auto-deploy.sh), so merging to main is the whole release.
# Pulling from inside the project means GitHub needs no access to it.
set -euo pipefail

P=ronak-personal-secrets
R=us-west1
cd "$(dirname "$0")/.."
SHA=$(git rev-parse --short=12 HEAD)

LIVE=$(gcloud run services describe slack-inbox --project=$P --region=$R --format='value(metadata.labels.commit)')
if [ "$LIVE" = "$SHA" ]; then echo "up to date: $SHA"; exit 0; fi

# A commit that is building now, or that already failed, is not tried again:
# push a fix, or run scripts/deploy.sh by hand.
SEEN=$(gcloud builds list --project=$P --region=$R --limit=1 --format='value(status)' \
  --filter="tags=commit-$SHA AND (status=QUEUED OR status=WORKING OR status=FAILURE OR status=TIMEOUT)")
if [ -n "$SEEN" ]; then echo "skipping $SHA: its build is $SEEN"; exit 0; fi

echo "deploying $SHA (live: ${LIVE:-unknown})"
exec bash scripts/deploy.sh
