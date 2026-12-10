#!/usr/bin/env bash
# Deploys a version on the VM (docs/runbooks/deploy.md). Run as root in /opt/ow:
#   sudo /opt/ow/deploy.sh <image tag>        # e.g. the commit's short hash Cloud Build tagged
# Writes .env from Secret Manager (the secret `ow-env`: every setting and secret the stack reads), pulls the
# images, runs the migrations and recreates what changed. The previous tag is kept in .previous-tag for a rollback
# (`deploy.sh $(cat .previous-tag)`).
# Nothing in /opt/ow changes until every image is pulled: a deploy cut off while pulling (it happened on 2026-11-20,
# the 1 GB VM in swap) leaves .env, .current-tag and .previous-tag as they were.
set -euo pipefail
cd "${OW_DIR:-/opt/ow}"

TAG=${1:?usage: deploy.sh <image tag>}
PROJECT=optiply-workflows
PREFIX=us-east1-docker.pkg.dev/$PROJECT/ow

umask 077
{
  gcloud secrets versions access latest --secret=ow-env --project="$PROJECT"
  echo
  echo "IMAGE_PREFIX=$PREFIX"
  echo "IMAGE_TAG=$TAG"
} >.env.new

# The database superuser's password: ow-env's POSTGRES_PASSWORD, random and URL-safe (it goes into DATABASE_URL). A
# missing or weak one stops the deploy here, before anything changes. (`ow`, the old fixed password, was a superuser
# login for anyone with a tunnel to the database.)
if [ "$(grep -c '^POSTGRES_PASSWORD=' .env.new)" != 1 ] || ! grep -Eq '^POSTGRES_PASSWORD=[A-Za-z0-9_-]{32,}$' .env.new; then
  rm -f .env.new
  echo "ow-env needs one POSTGRES_PASSWORD: 32 or more characters of A-Z a-z 0-9 _ - (docs/runbooks/deploy.md)" >&2
  exit 1
fi

# One image at a time: pulling them all at once pushed the 1 GB VM deep into swap.
COMPOSE_PARALLEL_LIMIT=1 docker compose -f docker-compose.prod.yml --env-file .env.new pull --quiet

mv .env.new .env
# Deploying the running version again keeps the version before it as the rollback.
if [ -f .current-tag ] && [ "$(cat .current-tag)" != "$TAG" ]; then cp .current-tag .previous-tag; fi
# Postgres first, then the superuser gets ow-env's password: POSTGRES_PASSWORD only applies when the database is first
# made, so an existing one keeps its old password until this. Every deploy sets it again (a change by hand is undone).
# psql reads it from the container's environment (\getenv), so it never shows in a command line.
docker compose -f docker-compose.prod.yml up -d --wait postgres
docker compose -f docker-compose.prod.yml exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U ow -d optiply_workflows <<'SQL'
\getenv pw POSTGRES_PASSWORD
ALTER ROLE ow PASSWORD :'pw';
SQL
docker compose -f docker-compose.prod.yml up -d --remove-orphans
echo "$TAG" >.current-tag

# Old images go: the disk is small.
docker image prune -af --filter "until=168h" >/dev/null || true
docker compose -f docker-compose.prod.yml ps --format '{{.Service}}: {{.Status}}'
