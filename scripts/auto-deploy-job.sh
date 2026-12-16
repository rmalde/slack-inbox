#!/bin/bash
# The Cloud Run job slack-inbox-deployer: every few minutes, if main has a
# commit that was never tried, start one Cloud Build that tests it, builds the
# image and puts it live. scripts/setup-auto-deploy.sh copies this file into
# the job, so a change here takes effect only when that is run again.
#
# It pulls from inside the project, so GitHub has no access to it. The job's
# identity can start builds; the build's identity can only swap the image on
# the service. Settings and secrets still change through scripts/deploy.sh.
set -euo pipefail

P=ronak-personal-secrets
R=us-west1
REPO=https://github.com/rmalde/slack-inbox
BUCKET=$P-task-releases

SHA=$(git ls-remote "$REPO" refs/heads/main | cut -c1-40)
echo "$SHA" | grep -qE '^[0-9a-f]{40}$' || { echo "could not read main"; exit 1; }

PY=$(gcloud info --format='value(basic.python_location)')
TOKEN=$(curl -sf -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token | "$PY" -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')
api() { curl -s -o /tmp/out -w '%{http_code}' -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' "$@"; }

# One try per commit: creating its marker fails if it is already there.
MARK=state%2Fslack-inbox%2F$SHA.json
CODE=$(api -X POST --data-binary "{\"startedAt\":\"$(date -u +%FT%TZ)\"}" \
  "https://storage.googleapis.com/upload/storage/v1/b/$BUCKET/o?uploadType=media&ifGenerationMatch=0&name=$MARK")
[ "$CODE" = 412 ] && { echo "nothing new: $SHA"; exit 0; }
[ "$CODE" = 200 ] || { echo "marker failed: $CODE"; cat /tmp/out; exit 1; }

SHA=$SHA P=$P R=$R REPO=$REPO "$PY" > /tmp/build.json <<'PY'
import json, os
P, R, REPO, SHA = (os.environ[k] for k in ('P', 'R', 'REPO', 'SHA'))
tag = SHA[:12]
image = f'{R}-docker.pkg.dev/{P}/personal-tasks/slack-inbox:{tag}'
sh = lambda id, name, script: {'id': id, 'name': name, 'entrypoint': 'bash', 'args': ['-ceu', script]}
sdk = 'gcr.io/google.com/cloudsdktool/google-cloud-cli:slim'
print(json.dumps({
    'serviceAccount': f'projects/{P}/serviceAccounts/task-cloud-release@{P}.iam.gserviceaccount.com',
    'timeout': '1500s',
    'tags': ['slack-inbox', f'commit-{tag}'],
    'options': {'logging': 'CLOUD_LOGGING_ONLY'},
    'steps': [
        sh('source', sdk, f'git clone -q {REPO} . && git checkout -q {SHA}'),
        sh('test', 'node:22-bookworm-slim', 'cp -r /workspace /tmp/t && cd /tmp/t && npm ci --ignore-scripts --no-audit --no-fund && npm test'),
        {'id': 'build', 'name': 'gcr.io/cloud-builders/docker', 'args': ['build', '--label', f'org.opencontainers.image.revision={tag}', '-t', image, '.']},
        {'id': 'push', 'name': 'gcr.io/cloud-builders/docker', 'args': ['push', image]},
        # Skip if main moved on while this built: the newer commit has its own build.
        sh('deploy', sdk, f'git ls-remote {REPO} refs/heads/main | grep -q ^{SHA} || {{ echo "main moved on"; exit 0; }}; '
                          f'gcloud run services update slack-inbox --project={P} --region={R} --image={image} --update-labels=commit={tag}'),
    ],
}))
PY
CODE=$(api -X POST --data-binary @/tmp/build.json "https://cloudbuild.googleapis.com/v1/projects/$P/locations/$R/builds")
if [ "$CODE" != 200 ]; then
  echo "build not started: $CODE"; cat /tmp/out
  api -X DELETE "https://storage.googleapis.com/storage/v1/b/$BUCKET/o/$MARK" || true
  exit 1
fi
echo "deploying $SHA"
