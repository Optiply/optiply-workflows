#!/usr/bin/env bash
# Deploys a version on the VM (docs/runbooks/deploy.md). Run as root:
#   sudo /opt/ow/deploy.sh <image tag>        # e.g. the commit's short hash Cloud Build tagged
#   sudo /opt/ow/next.XXXXXXXX/deploy.sh <tag> # the workflow: deploy/ staged in its own folder, installed by this script
# Writes .env from Secret Manager (the secret `ow-env`: every setting and secret the stack reads), pulls the
# images, runs the migrations and recreates what changed. The previous tag is kept in .previous-tag for a rollback
# (`sudo sh -c '/opt/ow/deploy.sh "$(cat /opt/ow/.previous-tag)"'`: the tag files are root's).
# Nothing in /opt/ow changes until ow-env passes its checks and every image is pulled: a deploy cut off while pulling
# (it happened on 2026-11-20, the 1 GB VM in swap) leaves .env, the tag files and the deploy files as they were. Run
# from a staging folder (/opt/ow/next.XXXXXXXX), the new deploy files (compose file, Caddyfile, scripts) are installed only then, together with
# the new .env, so the two always match (a compose file that needs a setting the old .env lacks would stop every
# compose command on the VM, the nightly backup's included).
set -euo pipefail
OW=${OW_DIR:-/opt/ow}
SRC=$(cd "$(dirname "$0")" && pwd -P)
cd "$OW"
OW=$(pwd -P)
# Only from the installed copy, or from a staging folder of one deploy's own (installed, then removed, below).
if [ "$SRC" != "$OW" ] && ! [[ "$SRC" =~ ^"$OW"/next\.[A-Za-z0-9]{8}$ ]]; then
  echo "Run deploy.sh from $OW or a staging folder $OW/next.XXXXXXXX, not $SRC" >&2
  exit 1
fi

TAG=${1:?usage: deploy.sh <image tag>}
# Only a tag's characters (it comes from a file on a rollback).
[[ "$TAG" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || { echo "Not a valid image tag: $TAG" >&2; exit 1; }
PROJECT=optiply-workflows
PREFIX=us-east1-docker.pkg.dev/$PROJECT/ow
# The project folder is /opt/ow also when the compose file read is the staging folder's (same project name, same .env).
dc() { docker compose --project-directory "$OW" "$@"; }

umask 077
# One deploy at a time (a rollback started while a stuck deploy still runs, a deploy by hand near 18:00): the second
# waits up to 10 minutes for the first, then gives up without touching anything. Each staged deploy has its own folder,
# so the waiting one's files are its own.
exec 9>/run/ow-deploy.lock
flock -w 600 9 || { echo "Another deploy.sh is still running after 10 minutes: not deploying $TAG" >&2; exit 1; }
# Staging folders a failed deploy left behind (a day old: a waiting deploy's is minutes old).
find "$OW" -maxdepth 1 -type d -name 'next.*' -mmin +1440 ! -path "$SRC" -exec rm -rf {} +
# A deploy that stops before the moves below leaves no half-made .env.new, tag file or deploy file.
trap 'rm -f "$OW/.env.new" "$OW/.current-tag.new" "$OW/.previous-tag.new" "$OW"/.new.*' EXIT
{
  gcloud secrets versions access latest --secret=ow-env --project="$PROJECT"
  echo
  echo "IMAGE_PREFIX=$PREFIX"
  echo "IMAGE_TAG=$TAG"
} >.env.new

# The database superuser's password: ow-env's POSTGRES_PASSWORD, random and URL-safe (it goes into DATABASE_URL). A
# missing or weak one stops the deploy here, before anything changes. (`ow`, the old fixed password, was a superuser
# login for anyone with a tunnel to the database.) Exactly one line may name it, the strict one: Compose's .env
# reader also takes `export POSTGRES_PASSWORD=…`, `POSTGRES_PASSWORD: …` or an indented line, and the last one wins,
# so a second, weak definition in another form would pass a check of the strict line alone.
if [ "$(grep -c 'POSTGRES_PASSWORD' .env.new)" != 1 ] || ! grep -Eq '^POSTGRES_PASSWORD=[A-Za-z0-9_-]{32,}$' .env.new; then
  echo "ow-env needs exactly one line naming POSTGRES_PASSWORD (comments and other names containing it count too):" \
    "POSTGRES_PASSWORD=<32 or more of A-Z a-z 0-9 _ ->, see docs/runbooks/deploy.md" >&2
  exit 1
fi

# One image at a time: pulling them all at once pushed the 1 GB VM deep into swap. With the compose file that will be
# installed, which also checks that it reads with the new .env.
COMPOSE_PARALLEL_LIMIT=1 dc -f "$SRC/docker-compose.prod.yml" --env-file .env.new pull --quiet

# Everything checked: the new deploy files and the new .env go in together. Each file is first copied next to its
# place (.new.<name>; a full disk stops the deploy here and leaves the old files whole), then all are renamed into
# place, .env first: a rename doesn't write, so it can't be cut off half way, and if the deploy stops between renames
# the old compose file with the new .env still works (extra settings are ignored), not the other way round.
if [ "$SRC" != "$OW" ]; then
  names=()
  for f in "$SRC"/*; do
    [ -f "$f" ] && [ ! -L "$f" ] || { echo "Not a plain file in $SRC: $f" >&2; exit 1; }
    n=$(basename "$f")
    cp "$f" "$OW/.new.$n"
    case "$n" in *.sh) chmod +x "$OW/.new.$n" ;; esac
    names+=("$n")
  done
  mv .env.new .env
  for n in "${names[@]}"; do mv -f "$OW/.new.$n" "$OW/$n"; done
else
  mv .env.new .env
fi
[ "$SRC" = "$OW" ] || rm -rf "$SRC"
PREV=""
[ -f .current-tag ] && PREV=$(cat .current-tag)
# Deploying the running version again keeps the version before it as the rollback.
# Copied beside it and renamed, like .current-tag below: a full disk can't leave it empty.
if [ -n "$PREV" ] && [ "$PREV" != "$TAG" ]; then
  cp .current-tag .previous-tag.new
  mv .previous-tag.new .previous-tag
fi

# Postgres first, then the superuser gets ow-env's password: POSTGRES_PASSWORD only applies when the database is first
# made, so an existing one keeps its old password until this. Every deploy sets it again (a change by hand is undone).
# psql reads it from the container's environment (\getenv), so it never shows in a command line. The session turns off
# every kind of statement logging (failed, all or DDL, slow, sampled), whatever the server's settings, so the statements
# that carry the value can't reach Postgres's log.
dc -f docker-compose.prod.yml up -d --wait postgres
# The value is checked again inside the container: it comes from the compose file in use, so a compose file that
# hard-codes a weak one (an old one put back) stops the deploy here instead of setting it.
dc -f docker-compose.prod.yml exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U ow -d optiply_workflows <<'SQL'
SET log_min_error_statement = panic;
SET log_statement = 'none';
SET log_duration = off;
SET log_min_duration_statement = -1;
SET log_min_duration_sample = -1;
SET log_transaction_sample_rate = 0;
SET debug_print_parse = off;
SET debug_print_rewritten = off;
SET debug_print_plan = off;
\getenv pw POSTGRES_PASSWORD
\if :{?pw}
SELECT :'pw' ~ '^[A-Za-z0-9_-]{32,}$' AS pw_ok \gset
\else
\set pw_ok f
\endif
\if :pw_ok
ALTER ROLE ow PASSWORD :'pw';
\else
DO $$ BEGIN RAISE EXCEPTION 'the postgres container has no strong POSTGRES_PASSWORD (check the compose file): ow keeps its password'; END $$;
\endif
SQL
# From here the app still running may hold the old password. If the rest fails (a migration, a pull, the VM in swap),
# the version that was running comes back with the new .env, so a failed deploy leaves the old version serving, as
# before the password was set here. Then the deploy still fails.
if ! dc -f docker-compose.prod.yml up -d --remove-orphans; then
  echo "deploy.sh: starting $TAG failed; bringing ${PREV:-the running version} back up" >&2
  if [ -n "$PREV" ]; then
    # Every service but migrate (the older image's migrations are already in), at the running version.
    services=$(dc -f docker-compose.prod.yml config --services | grep -vx migrate) || true
    # shellcheck disable=SC2086 # one service name per word
    IMAGE_TAG=$PREV dc -f docker-compose.prod.yml up -d --no-deps $services || true
  fi
  exit 1
fi
# Written beside it and renamed: a full disk can't leave it empty (the rollback reads it). Two commands, not an &&
# list: set -e then stops the deploy, failed, if the write fails, instead of going on with a stale tag.
echo "$TAG" >.current-tag.new
mv .current-tag.new .current-tag

# Old images go: the disk is small.
docker image prune -af --filter "until=168h" >/dev/null || true
dc -f docker-compose.prod.yml ps --format '{{.Service}}: {{.Status}}'
