#!/usr/bin/env bash
# The nightly database backup (cron, deploy/vm-setup.sh; docs/runbooks/deploy.md and backup.md): a pg_dump to the
# bucket gs://optiply-workflows-backups, which deletes dumps after 30 days. The encryption keys are NOT in it: they
# live in Secret Manager (`ow-env`), apart from the backups on purpose.
# The dump goes to a file first and is uploaded only if pg_dump succeeded and the file holds a readable archive: a
# failed dump piped straight to the bucket left an empty object that looks like a backup in a listing.
set -euo pipefail
cd /opt/ow
umask 077
# One backup at a time (cron at 03:00, or by hand before a risky change): a second one waits up to 30 minutes.
exec 9>/run/ow-backup.lock
flock -w 1800 9 || { echo "$(date -u) backup FAILED: another backup still running after 30 minutes" >&2; exit 1; }
# With the lock held, any dump here was left by a backup killed before its trap ran (the OOM killer, a reboot): a
# full copy of the data, removed.
find /var/tmp -maxdepth 1 -name 'ow-backup.*' -type f -user root -delete
# The time once the lock is held, to the second: a backup that waited mustn't reuse the first one's name (the VM may
# not overwrite).
STAMP=$(date -u +%Y-%m-%dT%H%M%S)
DUMP=$(mktemp /var/tmp/ow-backup.XXXXXX)
trap 'rm -f "$DUMP"' EXIT
docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U ow -Fc optiply_workflows >"$DUMP"
# A custom-format dump starts with PGDMP and lists its contents.
[ "$(head -c 5 "$DUMP")" = PGDMP ] || { echo "$(date -u) backup FAILED: the dump is empty or not an archive" >&2; exit 1; }
docker compose -f docker-compose.prod.yml exec -T postgres pg_restore --list <"$DUMP" >/dev/null
gcloud storage cp "$DUMP" "gs://optiply-workflows-backups/ow-$STAMP.dump"
echo "$(date -u) backup ow-$STAMP.dump done ($(wc -c <"$DUMP") bytes)"
