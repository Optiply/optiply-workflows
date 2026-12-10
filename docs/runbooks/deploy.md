# Deploy: production on Google Cloud

Optiply Workflows in production: one small VM in the Google Cloud project **`optiply-workflows`**, running the
Docker Compose stack in `deploy/`. Set up in session 54 (2026-11-14).

**Budget: €5 a month at most.** Everything here is chosen for Google Cloud's free tier. Before adding or resizing
anything, check its price; the budget alert (step 2) warns at €5 but doesn't stop spending.

## What runs where

| Part | Where | Cost |
|---|---|---|
| The whole stack (app, Postgres, the runners, Caddy for HTTPS) | VM `ow-prod`, **e2-micro** (2 shared vCPUs, 1 GB), Debian 12, `us-east1-b`, 30 GB standard disk | Free tier (one e2-micro, 30 GB standard disk, US regions only) |
| Its public address | Static IP `ow-prod-ip` | Possibly ~$3.65 a month (Google's pages disagree whether the free tier covers it) |
| Images | Artifact Registry `us-east1-docker.pkg.dev/optiply-workflows/ow`, the last 3 versions kept (cleanup policy) | 0.5 GB free, then ~$0.10/GB a month. **A version (the 5 images) is ~0.8 GB**: builds share few layers, so even one version is over the free 0.5 GB. Two versions (current + rollback) ≈ 1.5 GB ≈ $0.10 a month; three ≈ $0.18 (2026-11-18) |
| Image builds | Cloud Build, default machine | 2,500 build-minutes a month free |
| Settings and secrets | Secret Manager: `ow-env` (the whole `.env`), `ow-db-readonly` (the read-only database user's password) | Free (up to 6 active versions) |
| Backups | Bucket `gs://optiply-workflows-backups` (`us-east1`), nightly `pg_dump`, deleted after 30 days | Free (5 GB in US regions) |
| Traffic | Out of the VM | 1 GB a month free from North America; then ~$0.12/GB. Caddy compresses. |

The stack is sized for 1 GB (`deploy/docker-compose.prod.yml`): the API and worker in one process (`ROLE=all`), no
Kafka, Postgres tuned small, Python, SDK and JDBC runners one job at a time, the JVM's heap at 128 MB. The VM has
compressed swap in memory (zram) and a 1 GB swap file (`deploy/vm-setup.sh`).

## First setup (once)

Run from the repo on a machine with `gcloud` signed in as a project owner. `P=optiply-workflows`.

1. **Services:** `gcloud services enable compute.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com secretmanager.googleapis.com storage.googleapis.com iap.googleapis.com --project $P`
2. **Budget alert at €5** (Billing → Budgets & alerts, or `gcloud billing budgets create`): 50 %, 90 %, 100 %.
3. **Registry:** `gcloud artifacts repositories create ow --repository-format=docker --location=us-east1 --project $P`, with a cleanup policy keeping the 3 newest versions.
4. **The build's identity** (since 2026-12-07; `deploy/cloudbuild.yaml` names it, so a build fails without it): create
   the source bucket `gs://optiply-workflows_cloudbuild` (`US`, uniform access, public access prevention enforced) and
   a service account `ow-builder` with `roles/logging.logWriter` (project), `roles/artifactregistry.writer` on the `ow`
   repository and `roles/storage.objectViewer` on that bucket; no keys. Give `roles/iam.serviceAccountUser` on
   `ow-builder` to `gh-deployer` (once it exists, see "Sign-in without a key") and to whoever runs step 5 by hand
   (owners already have it).
5. **Build the images:** `gcloud builds submit --gcs-source-staging-dir gs://optiply-workflows_cloudbuild/source --project $P --region us-east1 --config deploy/cloudbuild.yaml --substitutions _TAG=$(git rev-parse --short HEAD) .` (uploads the source without `.env`: `.gcloudignore`).
6. **The VM's identity:** a service account `ow-vm-prod` (IDs need 6+ characters) with `roles/artifactregistry.reader`, `roles/secretmanager.secretAccessor` (on `ow-env`) and `roles/storage.objectCreator` and `roles/storage.objectViewer` (both on the backups bucket: `backup.sh` streams the dump, and a streamed upload also reads the object, so Creator alone fails with 403; neither can delete a backup), plus `roles/logging.logWriter`.
7. **Address and VM:** a static IP `ow-prod-ip` in `us-east1`; the VM `ow-prod` (`e2-micro`, `us-east1-b`, Debian 12, 30 GB **pd-standard**, service account `ow-vm-prod`, scope `cloud-platform`, tag `ow-prod`). Firewall (target tag `ow-prod`): `ow-allow-web` 80 and 443 from anywhere; `ow-allow-iap-ssh` 22 from IAP's range `35.235.240.0/20` (priority 800); `ow-deny-admin-ports` 22 and 3389 from anywhere (priority 900, over the default network's open SSH/RDP rules). SSH: `gcloud compute ssh ow-prod --zone us-east1-b --tunnel-through-iap`.
8. **The backups bucket:** `gs://optiply-workflows-backups` in `us-east1`, standard class, uniform access, lifecycle "delete after 30 days".
9. **Sign-in, Optiply's Auth0** (session 58, as the feedback app): the Auth0 application "Optiply Workflows" (single-page
   app, no client secret) allows `https://<SITE_ADDRESS>` as its callback and logout URL, so the sign-in comes back to
   the site's root (`OIDC_CALLBACK_PATH=/`; the server answers `/` with `code` and `state` before the web app) and
   signing out returns there. (Checked 2026-11-18: Auth0 answered 403 to `/api/auth/oidc/callback`, 302 to the root;
   `/v2/logout` refused `returnTo=…/login`.) In `ow-env`: `OIDC_ISSUER=https://optiply.eu.auth0.com/`,
   `OIDC_CLIENT_ID=<its client id>`, `OIDC_PROVIDER_NAME=Optiply`, `OIDC_CALLBACK_PATH=/`, and **no**
   `OIDC_CLIENT_SECRET` (with one, the code exchange sends it, and Auth0 refuses a secret for a public client).
   The rules stay the server's: a verified email, `@optiply.nl` or invited, an admin's approval the first time; people
   are matched by email, so existing accounts carry over. (Before: Google: Google Cloud console → APIs & Services →
   OAuth consent screen **Internal**; an OAuth client ID, Web application, redirect URI
   `https://<SITE_ADDRESS>/api/auth/oidc/callback`; `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`, issuer the default.)
10. **The secret `ow-env`:** a `.env` with `PUBLIC_URL=https://<SITE_ADDRESS>`, `SITE_ADDRESS`, `SESSION_SECRET` (new), `ENCRYPTION_KEYS` and `ENCRYPTION_KEY_CURRENT` (**the same as the data's**: the resources' credentials are encrypted with them), the sign-in's `OIDC_*` (step 8), `OIDC_ALLOWED_DOMAIN=optiply.nl`, the four runner tokens and `METRICS_TOKEN` (new, random; without it `/metrics` is public), `POSTGRES_PASSWORD` (new, random, URL-safe: `openssl rand -base64 33 | tr '+/' '-_'`; the database superuser `ow`'s password, which `deploy.sh` checks and sets), `GOOGLE_SERVER_IDENTITY` if used. `gcloud secrets create ow-env --data-file=… --replication-policy=user-managed --locations=us-east1`; delete the local file after.
11. **On the VM:** copy `deploy/*` and `apps/code-executor/seccomp.json` to `/opt/ow`, then `sudo bash /opt/ow/vm-setup.sh`.
12. **The data:** see "Moving the data" below. Then `sudo /opt/ow/deploy.sh <tag>`.
13. **Check:** `https://<SITE_ADDRESS>/api/health` gives 200; sign in (straight to Auth0); approve colleagues in Settings → Users.

Until `workflows.optiply.nl` exists, `SITE_ADDRESS` is the IP as an sslip.io name, e.g. `34-75-1-2.sslip.io`.

## Moving the data

From the source stack: `docker compose exec -T postgres pg_dump -U ow -Fc optiply_workflows > ow.dump`. Copy it to
the VM (`gcloud compute scp --tunnel-through-iap`), then there: start only Postgres
(`docker compose -f docker-compose.prod.yml up -d postgres`), `pg_restore -U ow -d optiply_workflows --clean
--if-exists --no-owner < ow.dump`, and clear the run history (`truncate workflow_runs cascade` takes block runs, their
payloads and the run logs with it). Then `deploy.sh`. The encryption keys in `ow-env` must be the source's.

## Everyday

- **Deploy a version:** build it (step 5, tag = the commit's short hash), then on the VM `sudo /opt/ow/deploy.sh <tag>`.
  Migrations run by themselves (`migrate`).
- **Roll back:** `sudo sh -c '/opt/ow/deploy.sh "$(cat /opt/ow/.previous-tag)"'` (the tag files are root's: a
  `$(cat …)` outside `sudo` reads nothing, and the workflow's automatic rollback did that until 2026-12). Migrations only add things, so an older image
  runs on the newer schema; for a migration that doesn't, restore the backup taken before.
- **After a deploy, keep only two versions** (the current tag and `.previous-tag`, for a rollback), in both places:
  - **The registry** (each version ~0.8 GB, billed past 0.5 GB): for each image (`app`, `code-executor`,
    `jdbc-runner`, `python-builder`, `sdk-runner`), `gcloud artifacts docker images list
    us-east1-docker.pkg.dev/$P/ow/<image> --include-tags`, then for an older tag `gcloud artifacts docker images delete
    us-east1-docker.pkg.dev/$P/ow/<image>@<digest> --delete-tags --quiet`. The cleanup policy alone keeps three.
  - **The VM's disk** (each version ~3.3 GB unpacked; `deploy.sh` only prunes images older than 7 days, so frequent
    deploys pile up): `sudo docker rmi us-east1-docker.pkg.dev/$P/ow/<image>:<old tag>` for each image and older tag.
    Not `docker image prune -a`: Postgres runs from an untagged image when `postgres:18` was pulled anew.
- **Logs:** `docker compose -f docker-compose.prod.yml logs --since 1h app`.
- **Memory:** `free -m`, `docker stats --no-stream`. Lots of swap in use means the VM is too small (see "Bigger").

## Automatic deploys (GitHub Actions)

**From `github.com/Optiply/optiply-workflows`** (since 2026-11-18; before, the personal repo, whose trust was
removed). **Once a day, weekdays at 18:00 Amsterdam time** (since 2026-11-19; before, every merge deployed),
`.github/workflows/deploy.yml` deploys the latest commit on `main` that passed CI, unless production already runs it
(`/opt/ow/.current-tag`): Cloud Build builds the images (tag = the commit's 7-character hash), `deploy/` is staged on
the VM in a folder of its own (`/opt/ow/next.XXXXXXXX`), its `deploy.sh <tag>` runs (migrations included), then `/api/health` must answer 200 within 3 minutes, or it rolls
back and the run fails: to `.previous-tag` if the new version was installed (`.current-tag` = it), otherwise the
version still running is deployed again (`deploy.sh` stopped before changing it; `.previous-tag` is then two back).
With neither tag file readable it says so and doesn't roll back. Merging to `main` doesn't deploy: several merges a day go out together.

- **The schedule:** GitHub's cron is UTC, so it fires at 16:00 and 17:00 UTC; the run that isn't 18:00 in Amsterdam
  (summer +0200, winter +0100) stops at "Pick the commit". GitHub can start scheduled runs some minutes late. In a public
  repository GitHub switches schedules off after 60 days without activity (Actions → Deploy → Enable workflow).
- **By hand:** Actions → Deploy → Run workflow (on `main`), for an urgent fix or anything that can't wait for 18:00.
  Leave "tag" empty to build and deploy `main`'s head (it doesn't wait for CI: check it's green first); give an
  already-built tag (a short hash, or `s54a`) to deploy that version, e.g. to roll back. Only `main` can deploy.
- **Docs only:** changes only under `docs/` or to `*.md` files run no CI (`paths-ignore`), so they're never deployed.
  For a mixed change that still shouldn't rebuild, `[skip ci]` in the commit (and the merge commit's) message.
- **Pull requests:** a draft PR runs only `check` (lint, types, unit tests); e2e and the image builds run once it's
  marked ready for review, and on every push after that. A new push cancels the branch's older run. Usual rhythm: one
  branch and draft PR per working session, seen during the day on the local stack (`localhost:3000`) or `pnpm dev`,
  marked ready and merged at the end; it goes live at 18:00.
- **On the VM** (since 2026-11-20): the workflow starts `deploy.sh` as its own systemd unit (`ow-deploy-<run id>-<attempt>`)
  and follows it with short SSH calls, so a dropped connection can't cut it off; its output is in
  `/var/log/ow-deploy-<run id>-<attempt>.log` (and in the run's log at the end). `deploy.sh` pulls every image first
  (one at a time, from `.env.new`), and only then changes `.env`, `.current-tag` and `.previous-tag`: a deploy that fails
  while pulling leaves the server as it was. Deploying the running tag again keeps `.previous-tag`. Why: on 2026-11-20
  the 1 GB VM went deep into swap pulling five images at once, the app restarted, and the SSH session running
  `deploy.sh` dropped after it had already rewritten `.env` and `.previous-tag`.
- **Staged deploy files** (since 2026-12): the workflow uploads `deploy/` to a new, randomly named folder
  (`/tmp/ow-deploy.XXXXXXXX`, the deploy user's, mode 700), moves it as root to a staging folder of its own (`/opt/ow/next.XXXXXXXX`, root's, mode 700,
  so two deploys, one by hand, can't swap each other's files) and runs that folder's `deploy.sh`, which checks `ow-env`, pulls with the new compose file, and only then installs the files into
  `/opt/ow` together with the new `.env` (each copied to `.new.<name>` first, then all renamed into place, `.env` first,
  so a full disk can't leave a cut-off file, and a deploy stopped between renames leaves the old compose file with the
  new `.env`, which works; the staging folder is removed). One `deploy.sh` at a time (`flock` on `/run/ow-deploy.lock`;
  a second waits up to 10 minutes, which counts against the workflow's 25-minute deploy deadline). The tag files are written beside and renamed, so they're never left empty. Why: the files used to go straight into `/opt/ow`, so a
  compose file needing a setting the old `.env` lacked (a refused deploy) stopped every compose command on the VM, the
  03:00 backup's too. A staging folder left by a failed deploy is removed by a deploy a day later; `/opt/ow/deploy.sh` by hand ignores it.
- **A failure after the password is set:** `deploy.sh` sets `ow`'s password before starting the new version. If that
  start fails (a migration, a pull, swap), it brings the running version back up (every service but `migrate`) with the
  new `.env` and fails, so a failed deploy leaves the old version serving; the health check's rollback follows.
- **Old images:** the workflow doesn't remove them: keep two versions (see "Everyday").
- **Sign-in without a key:** Workload Identity pool `github`, provider `github-actions` (condition, since
  2026-12-07: the repository's numeric ID `1463075571`, ref `refs/heads/main` and the workflow `deploy.yml`), service account `gh-deployer` (workloadIdentityUser for that
  repository's principalSet only):
  `roles/cloudbuild.builds.editor` + `roles/serviceusage.serviceUsageConsumer` (project), `roles/storage.admin` on
  `gs://optiply-workflows_cloudbuild`, `roles/iam.serviceAccountUser` on `ow-builder` (builds run as it since 2026-12-07; it may
  only write the `ow` registry, read the source bucket and write logs) and on `ow-vm-prod` (not on the default compute SA: it is disabled since
  2026-12-07), `roles/compute.osAdminLogin` + `roles/compute.viewer` on `ow-prod`, `roles/iap.tunnelResourceAccessor`
  on the project with the condition `destination.port == 22` (Google refuses that role on a single VM), and the custom
  role `owProjectReader` (only `compute.projects.get`) on the project: `gcloud compute ssh` reads the project's metadata
  before it connects. Without it the deploy stops at "Copy deploy/ to the VM" (2026-11-15).
  ```bash
  gcloud iam roles create owProjectReader --project optiply-workflows \
    --title "OW: read the project (gcloud compute ssh)" --permissions compute.projects.get --stage GA
  gcloud projects add-iam-policy-binding optiply-workflows --condition=None \
    --member serviceAccount:gh-deployer@optiply-workflows.iam.gserviceaccount.com \
    --role projects/optiply-workflows/roles/owProjectReader
  ```
- **Flaky tests on `main`:** the daily deploy takes the latest *green* commit, so a red CI on `main` holds the newest
  merge back (an older green one may still go out). When the failure is a known flaky test and the same code passed on
  its PR, deploy by hand instead of re-running CI again and again.
- **Cost:** Cloud Build's free 2,500 minutes a month (~8 per deploy); GitHub's Actions minutes.
- **A failed run:** its log links the Cloud Build log; a failed health check has already rolled back. Fix on a branch,
  merge again.

## Looking at the data

- **In the app:** Settings → Users (people, groups, sign-in, last login), Settings → Audit log. The app's Database
  section holds the apps' own tables (`owdb_production`), not the app's internal ones.
- **A database app (TablePlus, DBeaver, pgAdmin), read-only:** Postgres listens on the VM's `127.0.0.1:5432` only.
  1. Tunnel, kept open in a terminal:
     `gcloud compute ssh ow-prod --zone us-east1-b --tunnel-through-iap --project optiply-workflows -- -N -L 5433:127.0.0.1:5432`
  2. Connect to `localhost:5433`, database `optiply_workflows`, user `ow_readonly`, password:
     `gcloud secrets versions access latest --secret=ow-db-readonly --project optiply-workflows`
  `ow_readonly` reads every table in `public`, `drizzle`, `owdb_production` and `owdb_staging` (default privileges cover
  tables created later), sessions are read-only (`default_transaction_read_only`), queries stop after 60 s, 5
  connections at most. Made in session 54 by hand (not a migration): roles aren't in `pg_dump`, so a restore onto a new
  server needs it again (`CREATE ROLE … LOGIN PASSWORD …`, `GRANT CONNECT`, per schema `GRANT USAGE`, `GRANT SELECT ON
  ALL TABLES`, `ALTER DEFAULT PRIVILEGES FOR ROLE <owner> … GRANT SELECT ON TABLES`).
- **Ready-made queries:** `docs/runbooks/common-queries.sql` (people and access, workflows and runs, apps, resources,
  the audit log, sizes); all read-only, tested as `ow_readonly`.
- **SQL in a terminal (as the owner, can write: careful):**
  `gcloud compute ssh ow-prod --zone us-east1-b --tunnel-through-iap --project optiply-workflows -- sudo docker compose -f /opt/ow/docker-compose.prod.yml exec postgres psql -U ow optiply_workflows`
  (inside the container, no password asked). Through a tunnel, `ow` needs `POSTGRES_PASSWORD` from `ow-env`; it was the
  fixed `ow` until 2026-12 (a superuser login, which can run programs in the container, for anything that reached the
  tunnel). Use `ow_readonly` for looking.
- **The superuser's password:** `POSTGRES_PASSWORD` in `ow-env`. `deploy.sh` refuses a deploy without one (32 or more
  of `A-Z a-z 0-9 _ -`, on the only line of `ow-env` that names it), and sets it on the database at every deploy
  (`ALTER ROLE ow`, in a session with every kind of statement logging turned off, so the value can't reach Postgres's
  log whatever the server's settings; the value is checked inside the container first), so changing
  it is a new version of `ow-env` and a deploy. Add it to `ow-env` before the change that needs it is deployed. Rolling
  back the images keeps it (the compose file on the VM stays). **Never set `ow`'s password back to `ow`** (or anything
  weak): it is a superuser login, which can run programs in the container, for anything that reaches the database. If
  a compose file without `POSTGRES_PASSWORD` ever has to run again, put `ow-env`'s value into that file's
  `DATABASE_URL` **and** its postgres `POSTGRES_PASSWORD` (as root, on the VM only) instead: `deploy.sh` checks the
  value inside the postgres container too, and stops rather than set a weak one.
- **Re-running an old Deploy run:** GitHub's "Re-run jobs" on a run from before this change (2026-12) uses that run's
  commit, whose workflow copies the old `deploy/` (the fixed `ow:ow`) straight into `/opt/ow`. Don't: deploy or roll
  back with **Run workflow** and a tag.

## Backups and restore

Nightly at 03:00 UTC to `gs://optiply-workflows-backups` (`deploy/backup.sh`; log `/var/log/ow-backup.log`). The dump
goes to a file first (`/var/tmp/ow-backup.*`, root's, mode 600, removed after; one left by a killed backup is removed by
the next; one backup at a time, `flock` on `/run/ow-backup.lock`) and is uploaded only if `pg_dump` succeeded and `pg_restore --list` reads it (since 2026-12; before, a failed
dump could upload an empty object that looked like a backup). Restore:
`gcloud storage cp gs://optiply-workflows-backups/<file> -` into `pg_restore` as in "Moving the data". A dump is
useless without `ENCRYPTION_KEYS` (in `ow-env`), which is why they're kept apart. More: `backup.md`.

## Changes for later

- **The real domain (`workflows.optiply.nl`):** whoever runs optiply.nl's DNS adds an A record to `ow-prod-ip`. Then a
  new version of `ow-env` with the new `SITE_ADDRESS` and `PUBLIC_URL` (destroy the old version), the redirect URI
  added to the OAuth client, and `deploy.sh <current tag>`. Everyone signs in again; webhook URLs given out change.
- **Bigger (if 1 GB is too little):** stop the VM, `gcloud compute instances set-machine-type ow-prod
  --machine-type e2-small` (2 GB) or `e2-medium` (4 GB), start it. Not free: about €13 or €25 a month. Then raise
  `WORKER_CONCURRENCY`, `PYTHON_MAX_CONCURRENT`, `SDK_MAX_CONCURRENT`, `JDBC_HEAP_MB` in `ow-env`.
- **To Europe:** there's no free VM in Europe (an e2-micro there is ~€7 a month). A new VM in, say, `europe-west4`
  (steps 6–7, 11), a backup restored on it, the address moved (DNS, or a new sslip.io name), the old VM deleted.
  About an hour, a few minutes offline.
