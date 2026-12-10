# Cloud security: checks, baseline and fixes

The Google Cloud project **`optiply-workflows`** holds production (the VM `ow-prod`, its secrets, backups and
images). This project handles **sensitive information**: the goal is a high level of security at all times, inside
the **€5 a month cap** (see [deploy.md](deploy.md)).

This page is the **baseline**: the state we agreed on, and every security finding we accepted with its reason and
review date. The `cloud-security-checker` agent (`.claude/agents/cloud-security-checker.md`) compares the live
project against it and reports what differs. Set up in session 69 (2026-12-05).

## How to run it

Ask Claude Code: "run the cloud security checker" (or "check the cloud alerts").

- **It signs in for each run** (since 2026-12-07, F), not through your gcloud, and stores nothing long-lived: the
  script opens the browser for a Google sign-in of yours that asks only for the `iam` scope (the account chooser
  every time, so no sign-in goes through unseen; allow it the first time). It keeps that token in memory, asks for a
  15-minute `ow-cloud-checker` token (in this project only that account has a token creator, and Owner/Editor don't
  include it), and revokes your token at once (`auth.json` records whether the revoke worked; if not, the `auth`
  check fails, the agent reports it as High, and the token expires within the hour unless you remove it in Google
  Account → Security → Third-party connections). So **be at the Mac when you ask for a check**: it waits 2 minutes
  for the sign-in. A grant with any wider scope is refused. Stopped by a signal, the run stops gcloud, removes its
  token file and half-written results, and tries for 5 s to revoke your token if it is still live; if that fails or
  runs out it prints a warning (the agent reports it as High) and the token expires within the hour. Why not a stored sign-in: the
  `iam` scope also opens the IAM
  API with your rights (tested 2026-12-07: listing service accounts answered 200), so a stolen copy could create keys
  for any service account. One stored sign-in was made and tested that day, then revoked and deleted.
  - Once, the project's Desktop OAuth client (free; done 2026-12-07): Cloud Console → Google Auth Platform → Clients →
    Create client → **Desktop app**, name `ow-cloud-check` → Create → **Download JSON**, then
    `install -m 600 ~/Downloads/client_secret_<…>.json ~/.config/ow-cloud-check/client.json` (folder 700) and delete
    the download. A Desktop client's secret is not secret by design; the consent screen "Optiply Workflows" is
    internal (Optiply accounts only).
- It is **report only**, with three layers:
  1. **A read-only identity.** Every gcloud call runs as the service account `ow-cloud-checker`, with a 15-minute
     token the script asks for with your sign-in for that run (no key file, nothing stored; your gcloud sign-in is
     never used). Its custom role `owCloudChecker` holds only list/get/getIamPolicy permissions on the resources below
     (62 on 2026-12-05, including image listing in Artifact Registry: names and tags, not contents),
     plus `logging.viewAccessor` limited by IAM conditions to two log views: the `_Required` bucket's `_AllLogs`
     (Admin Activity and System Event audit logs) and, since 2026-12-07, the `_Default` bucket's `ow-data-access` (see
     "Audit logs"). Tested 2026-12-05: Google **denies** it the `ow-env` value, the backup objects, application logs
     and writes; 2026-12-07: it reads `ow-data-access` and is denied the rest of `_Default`.
  2. **One fixed, reviewed script, no free-form commands.** The agent's only command is
     `/usr/local/bin/node /Users/optiply/optiply-workflows/.claude/tools/cloud-collect.mjs` (absolute paths, no arguments: a relative
     path would run whatever is in the current folder, and `node` from PATH could be one of this user's). The guard
     runs it only while the script's sha256 is the one pinned in the guard, so a script changed outside a reviewed PR
     (by a person, a tool or an agent) is not run; changing the script means pinning its new hash in the same PR (a
     test fails until then). The script calls gcloud by its absolute path with only the system folders on PATH, in a
     settings folder of its own (`~/.config/ow-cloud-check/gcloud`), with only the checker's token (an access token
     file in a private folder, removed when the run ends), an allow-listed environment (no `PYTHONPATH`,
     `VIRTUAL_ENV`, proxies or `CLOUDSDK_*` of yours; Python run with `-S -I`) and a pinned Python
     (`/Library/Frameworks/Python.framework/Versions/3.13/bin/python3.13`, the python.org install; gcloud storage and
     artifacts need 3.10+), so your gcloud sign-in, your user settings (`~/.config/gcloud`) and your Python
     environment (`virtenv/`, `PYTHONPATH`) play no part. Still trusted, as the gcloud program itself is (see "Weak
     spots"): gcloud's installation settings (`~/google-cloud-sdk/properties`, yours: a proxy or endpoint set there
     would apply) and the pinned Python (writable by the macOS admin group, which includes you). The hook
     itself runs on `/usr/local/bin/node` too. The script runs every check as `ow-cloud-checker` (gcloud without a shell, prompts off, stdin
     closed) and writes the results to `~/.cache/ow-cloud-check/` (mode 700, files 600; not under `/tmp`, where the
     review agents may write). A run removes the previous results first and swaps its own in at the end, so a run that
     fails or is stopped leaves nothing that could pass for current; its temporary folder is removed too. The whole
     run stops starting gcloud calls 6 minutes after the checker's token arrives (worst case about 9¼ minutes in all,
     inside the agent's 10-minute timeout). Stopped by a signal (the timeout, Ctrl-C), it stops gcloud, removes the
     token and the half-written results and tries for 5 s to revoke your sign-in if it is still live (a warning if
     that fails or runs out; no new gcloud calls or token files after the signal); only a `kill -9` skips that,
     leaving the checker's token file (valid 15 minutes) until the next run removes it. A failed revoke fails the
     `auth` check (the agent reports it as High). The five log reads stop at 500 entries and say so
     (`truncated`); the other lists are complete. The agent
     reads those files and this page; its guard (`.claude/hooks/cloud-agent-guard.mjs`) allows exactly that command
     and reads only there, in `docs/`, `deploy/`, `.claude/agents/` and `AGENTS.md`, after resolving symlinks and
     ignoring letter case; a results file must be a single-link plain file in a private folder, and Grep over the
     folder is allowed only while every file in it is one. A new check means editing the script in a reviewed PR. (Two review rounds showed that a
     guard which parses free-form shell can't hold: every text tool has a way to run programs or read files.)
  3. **The guard fails closed**: `onFailure: block` (Claude Code 2.1.295 or later) blocks the call when the hook
     times out or crashes; without it, a failing PreToolUse hook lets the call through.
- You can run the script yourself to look at the raw results: `node .claude/tools/cloud-collect.mjs`.
- Only one owner (the one who set it up) may impersonate the account (`iam.serviceAccountTokenCreator` on the
  account itself). Another person who runs the agent needs the same grant.
- Its checks are free: gcloud reads, Security Command Center **Standard** (free) and audit-log reads.

## How a fix is made

1. The agent reports each problem with a proposed fix: the exact command, what it changes, how to undo it, and its
   **monthly cost**.
2. The user decides. Nothing in production changes without the user's yes.
3. The main session runs the approved fix, one change at a time: first save the current state (`describe … --format=yaml`
   into the session's scratchpad) so it can be undone, then the change, then a check that the site still works
   (health 200, IAP SSH where relevant).
4. Update this page (the expected state or the accepted list) and note it in `docs/handoff.md`. Docs-only, so a
   direct push to `main` (see `AGENTS.md`).

**Cost rule:** a fix that adds a monthly cost is proposed with its price, and anything that would take the total over
€5 a month is marked **not within the cap** and not proposed as the fix (give the free alternative, or accept the
finding). Never upgrade to Security Command Center Premium, add a load balancer, Cloud NAT, Cloud Armor, VPC flow logs
or a bigger VM without the user's explicit word.

## Expected state

Anything not listed here is drift: report it.

### Network and firewall (network `default`, auto mode)

| Rule | Direction / priority | Source | Allows / denies | Target |
|---|---|---|---|---|
| `ow-allow-web` | ingress, 1000 | 0.0.0.0/0 | allow tcp:80, tcp:443 | tag `ow-prod` |
| `ow-allow-iap-ssh` | ingress, 800 | 35.235.240.0/20 (IAP only) | allow tcp:22 | tag `ow-prod` |
| `ow-deny-admin-ports` | ingress, 900 | 0.0.0.0/0 | deny tcp:22, tcp:3389 | tag `ow-prod` |
| `default-allow-icmp` | ingress, 65534 | 0.0.0.0/0 | allow icmp | all |
| `default-allow-internal` | ingress, 65534 | 10.128.0.0/9 | allow all | all |

- `default-allow-ssh` and `default-allow-rdp` must **not** exist (deleted in session 60).
- From the internet only 80 and 443 answer. `http://104-196-197-26.sslip.io/` → **308** to `https://`; `/health` → 200.
- No forwarding rules (load balancers), no Cloud Routers / NAT.

### Compute

- One VM: `ow-prod`, **e2-micro**, `us-east1-b`, STANDARD provisioning, Shielded VM (secure boot, vTPM, integrity
  monitoring) on, no IP forwarding, tag `ow-prod`, service account `ow-vm-prod`.
- The VM's own IAM policy: `gh-deployer` with `roles/compute.osAdminLogin` (sudo through OS Login, for deploys) and
  `roles/compute.viewer`; nobody else. Owners reach it through their project role. Anyone else here: **Critical**.
- **Deletion protection on** (since 2026-12-05): `instances delete` fails until it's turned off on purpose.
- One disk: `ow-prod`, 30 GB **pd-standard**. No snapshots, images or machine images (backups go to the bucket):
  one made by anyone, even if deleted again, is a copy of production data, so the 30-day audit check lists
  `createSnapshot`, `images.insert`, `machineImages` and `disks.insert` too.
- Routes: only the `default` network's own, one to the internet gateway and one per subnet (44 on 2026-12-05).
- One address: `ow-prod-ip` 104.196.197.26 (`us-east1`), used by `ow-prod`.
- `enable-oslogin=TRUE` in the project metadata and on the VM.

### IAM (project policy)

- `roles/owner`: exactly **3 user accounts, all `@optiply.nl`**. Any change in that list: report it.
- No `allUsers` or `allAuthenticatedUsers` anywhere (project, buckets, repositories, secrets).
- Service accounts and their project roles:
  - `gh-deployer` (GitHub Actions, through Workload Identity, keyless): custom `owProjectReader`
    (only `compute.projects.get`), `cloudbuild.builds.editor`, `iap.tunnelResourceAccessor` with the condition
    `destination.port == 22` ("ssh-only"), `serviceusage.serviceUsageConsumer`. It may act as `ow-vm-prod` and `ow-builder` only (not the
    default compute account, since 2026-12-07).
  - `ow-builder` (Cloud Build runs `deploy/cloudbuild.yaml` as it, since 2026-12-07, keyless): project
    `logging.logWriter` only; `artifactregistry.writer` on the `ow` repository and `storage.objectViewer` on
    `optiply-workflows_cloudbuild` (resource level). Its own policy: only `gh-deployer` with
    `iam.serviceAccountUser`; no user-managed keys. Anything more (another role, another member, a token creator, a
    key): report it as High.
  - `ow-cloud-checker` (this check, keyless): custom `owCloudChecker` and `logging.viewAccessor` twice, each with a
    condition naming one view (`_Required/_AllLogs`, `_Default/ow-data-access`; see "How to run it"). Token creator:
    exactly one owner (the one who set it up).
    `owCloudChecker`'s 62 permissions (2026-12-05), all reads; `versions.get` on secrets is version metadata, not the
    value (`versions.access` is not in it). Anything added beyond this list: report it.
    - `artifactregistry`: dockerimages.get/list, repositories.get/getIamPolicy/list
    - `backupdr`: backupPlans.list, backupVaults.list
    - `compute`: addresses, disks, firewalls, forwardingRules, instances, networks, routers, routes, snapshots,
      subnetworks (get, list), instances.getIamPolicy, globalForwardingRules.list, projects.get, regions.list,
      zones.list
    - `iam`: roles, serviceAccountKeys, serviceAccounts, workloadIdentityPools, workloadIdentityPoolProviders (get,
      list), serviceAccounts.getIamPolicy
    - `logging`: buckets.list, sinks.get/list, views.list
    - `resourcemanager`: projects.get/getIamPolicy
    - `secretmanager`: secrets.get/getIamPolicy/list, versions.get/list
    - `securitycenter`: findings.group/list
    - `serviceusage`: services.get/list/use (`use` lets calls made as the account bill to this project)
    - `storage`: buckets.get/getIamPolicy/list
  - `ow-vm-prod` (the VM): `logging.logWriter`; reads `ow-env` and the `ow` images; writes and reads the backups bucket.
  - `961583540192-compute@` (default compute account): **disabled, no project roles, nobody may act as it** (since
    2026-12-07, A). Enabled again, any role on it, or builds running as it: report it as High. It is still the
    project's default Cloud Build account (`gcloud builds get-default-service-account`), so a build that doesn't
    name `ow-builder` fails, which is intended.
  - `sdk-index-reader`: **no project roles**; reader on the `optiply-python` repository only.
  - Google's own service agents (`service-961583540192@…`, `…@cloudbuild…`, `…@cloudservices…`): their usual roles.
- `roles/bigquery.jobUser` for the data platform's workload identity pool members (per-person BigQuery sign-in).
- Workload Identity: pool `github`, provider `github-actions`, condition (since 2026-12-07, D)
  `assertion.repository_id == '1463075571' && assertion.ref == 'refs/heads/main' &&
  assertion.workflow_ref.startsWith('Optiply/optiply-workflows/.github/workflows/deploy.yml@')`: only `deploy.yml`
  on `main` of the repository with that numeric ID (a deleted and re-created repository of the same name doesn't
  match). Any wider condition (by name only, another workflow, another branch): report it.

### Audit logs

- Admin Activity: always on (the `_Required` bucket, 400 days, locked).
- Log buckets: `_Required` (400 days, locked) and `_Default` (30 days). Views on `_Default`: Google's `_AllLogs` and
  `_Default`, and `ow-data-access` (since 2026-12-07) with exactly the filter `resource.type="audited_resource" OR
  resource.type="gcs_bucket" OR resource.type="service_account"`: the audit logs of Secret Manager, OS Login, IAM
  Credentials and Storage, never BigQuery's (they hold people's query text) or the VM's (application logs). A view
  filter may nest only one level and may use only `LOG_ID`, `resource.type` and `SOURCE`, so it lists resource
  types rather than services. `audited_resource` is shared by many Google services: today only Secret Manager and
  Storage have DATA_READ on (BigQuery logs under its own `bigquery_*` types), so nothing else reaches the view.
  **Turning on data-access logs for any other service needs a review of this view first** (what that service's
  entries would show the check). A wider filter: **High**. No exclusions; the audit check lists bucket, view and exclusion changes.
- Log sinks: only Google's two, `_Required` (Admin Activity, System Event and Access Transparency audit logs) and
  `_Default` (everything else, including data access), each into the bucket of the same name in this project, with
  Google's standard filters. Another sink (logs copied out of the project) or a `_Default` filter that leaves out
  `data_access`: **High**.
- **Data Access, DATA_READ, for `secretmanager.googleapis.com` and `storage.googleapis.com`** (since 2026-12-05):
  every read of a secret value and of a bucket object is logged in the `_Default` bucket (30 days). Expected readers:
  `ow-vm-prod` (the deploy reads `ow-env`, the backup job writes and lists) and `ow-builder` (reads the build source in `optiply-workflows_cloudbuild`). Anyone
  else reading `ow-env` or a backup: **High**. Owners see these in Logs Explorer; the check reads them through
  `ow-data-access` (`data-access-secrets-storage-30d`), with who asked for service account tokens
  (`data-access-tokens-14d`: the check's own runs for `ow-cloud-checker` are expected, any other is **High**) and
  people's SSH sign-ins (`ssh-people-14d`).

### Keys and secrets

- User-managed service account keys: **only** `ecd4bf58…` on `sdk-index-reader` (created 2026-11-16). Any other key
  on any account: report it as High.
- Secrets: `ow-env` (accessor: `ow-vm-prod` only; **only version 5**, since 2026-12-10: it added `POSTGRES_PASSWORD`,
  versions 1–4 destroyed the same day) and `ow-db-readonly` (no accessors; owners only). Another enabled `ow-env`
  version is drift unless a settings change is under way (deploy.md, "Changing a server setting"). Any other accessor: report it as High.

### Storage and images

- `optiply-workflows-backups` (US-EAST1) and `optiply-workflows_cloudbuild` (US): uniform access, public access
  prevention **enforced**, no public members, 7-day soft delete (the only way back if backups are deleted).
  Backups: `ow-vm-prod` objectCreator + objectViewer, plus the project's legacy owner/editor/viewer roles.
  Cloudbuild: `gh-deployer` `roles/storage.admin` (since 2026-11-21; could be narrowed, needs a test deploy), the
  `ow-builder` objectViewer, plus the legacy project roles.
- Artifact Registry `ow` (Docker, `us-east1`): reader `ow-vm-prod`, writer `ow-builder`; cleanup policies `keep-3-newest` and
  `delete-older` (older than 1 day, any tag); ≈2 GB, ≈$0.15 a month.
- Artifact Registry `optiply-python` (Python): reader `sdk-index-reader`.

### APIs

Security Command Center (Standard) enabled 2026-12-05 so findings can be read from the CLI. Cloud Resource Manager enabled 2026-12-05 (calls made as `ow-cloud-checker` are billed to this
project, so it needs the API to read the project's IAM policy). Enabled on 2026-12-05: analyticshub, apptopology, artifactregistry, bigquery and its connection,
datapolicy, datatransfer, migration, reservation and storage APIs, billingbudgets, cloudapis, cloudbilling,
cloudbuild, cloudtrace, compute, containerregistry, dataform, dataplex, datastore, iam, iamcredentials, iap, logging,
monitoring, oslogin, privilegedaccessmanager, pubsub, secretmanager, securitycenter, securitycentermanagement,
cloudresourcemanager, servicemanagement, servicenetworking, serviceusage, sql-component, storage-api, storage-component, storage,
telemetry. None has paid resources. **Backup and DR (`backupdr`) disabled on 2026-12-07 (E)**: it held no plans or
vaults. The check no longer lists plans and vaults; the API enabled again (in `services`): report it. A newly enabled paid API (Cloud NAT, Cloud Armor, SCC Premium, Cloud SQL, …) is
cost drift: report it.

BigQuery: a per-project daily query quota (set 2026-11-26, 30 GiB a day) keeps per-person queries
(`bigquery.jobUser`) inside the 1 TiB a month free tier.

## Accepted findings (Security Command Center)

| Category | Resource | Severity | Why accepted | Review |
|---|---|---|---|---|
| `OPEN_FIREWALL` | `ow-allow-web` | High | The site: 80/443 from anywhere. Caddy uses 80 for Let's Encrypt and redirects it to HTTPS. | When a load balancer fits the budget |
| `OPEN_HTTP_PORT` | `ow-allow-web` | High | Same rule; port 80 only redirects (308). | Same |
| `PUBLIC_IP_ADDRESS` | `ow-prod` | High | A load balancer is over the €5 cap. Only 80/443 reachable; SSH through IAP + OS Login. | Same |
| `USER_MANAGED_SERVICE_ACCOUNT_KEY` | `ecd4bf58…` (`sdk-index-reader`) | Medium | The private Python index needs it; reader on one repository only. | **Rotate by 2027-11-16** |
| `DEFAULT_NETWORK` | `default` | Medium | Moving one VM to a custom network means rebuilding it; little gain. | Next VM rebuild |
| `SKIP_DEFAULT_NETWORK_CREATION_ORG_POLICY` | `default` | Medium | An organization policy: Optiply's org admin decides. | — |
| `VPC_FLOW_LOGS_SETTINGS_NOT_RECOMMENDED` | `default` subnets (43) | Low | Flow logs cost money; over the cap. | When the budget allows |

A finding past its review date counts as new.

## Weak spots to revisit

Done on 2026-12-05 (after the first live check): data-access logs for Secret Manager and Storage (B), deletion
protection on `ow-prod` (C). Done on 2026-12-07: the Workload Identity condition on the repository's numeric ID and
`deploy.yml` only (D; tested the same day with a by-hand redeploy of `12bc028`, run 47799139522, green), and the
unused Backup and DR API turned off (E). The state before each change is in that session's scratchpad (gone now):
undo D by setting the old condition back (`assertion.repository == 'Optiply/optiply-workflows' && assertion.ref ==
'refs/heads/main'`), undo E with `gcloud services enable backupdr.googleapis.com`.

- **Default compute account had `roles/editor`** on the project, and Cloud Build builds ran as it (A, approved
  2026-12-07). Free. **Steps 1–3 done on 2026-12-07**; step 4 is open.
  1. Done 2026-12-07: `ow-builder` created with the three grants above; `gh-deployer` may act as it. A test build of
     `deploy/cloudbuild.yaml` as `ow-builder` (tag `test-ow-builder`, images deleted afterwards) passed.
  2. Done 2026-12-07: PR #35 merged as `7f5fb4a`; the by-hand deploy (run 47806874011) built it as `ow-builder`
     (build `0395fe15`) and went green. Production runs `7f5fb4a`, rollback `12bc028`.
  3. After that deploy is green **and its build ran as `ow-builder`** (`gcloud builds describe <id> --region us-east1
     --format='value(serviceAccount)'`; a green deploy of an older commit builds as the default account and doesn't
     count): save the state, then remove `roles/editor` from the default compute account, `gh-deployer`'s
     `iam.serviceAccountUser` on it and its objectViewer on the cloudbuild bucket. Then check nothing else runs as it
     (no VM, no other service: `ow-prod` runs as `ow-vm-prod`) and disable it (`gcloud iam service-accounts disable`),
     so anything that falls back to it fails instead of running quietly. Undo: enable it, add the grants back. Then
     update this page (docs-only commit to `main`). Done 2026-12-07, health 200 after each change; nothing else ran
     as it (one VM, on `ow-vm-prod`; no templates, keys or serverless APIs). A redeploy of `7f5fb4a` afterwards (run
     47811149640, no build) went green, so deploys don't need the old account.
  4. Later (with F): the checker can't see Cloud Build yet (`owCloudChecker` has no `cloudbuild.*` read; widening it
     needs the user's yes and a re-pin), so "builds running as another account" can't be reported until then. Also
     open: pin the deploy's actions to commit SHAs; the legacy `961583540192@cloudbuild` account still has
     `roles/cloudbuild.builds.builder` (check whether a caller can pick it; if so, remove its role or disable it).
- **The check's own sign-in (F), done 2026-12-07.** The check no longer uses your gcloud settings, credentials or
  Python environment, and stores no sign-in: you sign in (iam scope) for each run, that token is revoked as soon as
  the checker's 15-minute token exists; see "How to run it". Left: the gcloud program itself
  (`~/google-cloud-sdk`, with its installation settings file `properties`, which can set a proxy or API endpoints)
  is still yours (writable by anything running as you), and the pinned Python is writable by the macOS admin group;
  both run only with the checker's read-only 15-minute token, but whoever changed them could copy that token or fake
  the results.
- **The data-access logs for the check, done 2026-12-07:** the `ow-data-access` view and its conditioned grant
  (see "Audit logs").
- **The review agents run in an OS sandbox (2026-12-09)**, the wall their guard can't be (it decides from a command's
  text, and `node -e` or a test can do anything). Every Bash command the guard allows runs, approved by the guard
  itself (auto mode won't approve a command a hook rewrote), with two layers (`.claude/tools/review-sandbox.mjs`):
  1. **As a separate macOS user, `_owreview`** (made once with `sudo .claude/tools/review-user-setup.sh`: a hidden
     service user with its own group, not in `staff`, no password or shell; one sudoers rule lets the user start the
     sandbox and `kill` as it, and gives it nothing). The kernel keeps it out of your home folder, your processes'
     arguments and environments (`KERN_PROCARGS2`, which Seatbelt doesn't gate), signals to them, and your Postgres
     shared memory, whatever Seatbelt allows.
  2. **In macOS Seatbelt, deny-by-default.** It reads only its run folder (`/private/tmp/ow-review-<uid>/run-<random>`,
     a new random folder each `prepare`, the user's, private, checked; `_owreview` may only pass through and add its
     folders) and the system and toolchains; writes only the copy's build output and the run's `home/` (the sources and
     `.git` stay as committed); gets a clean environment (no session tokens; git without global or system settings, so
     a file planted in the home can't change what `git diff` shows); and has no DNS, no Internet, no Unix sockets
     (Docker Desktop, ssh-agent, the Chrome bridge, Claude Code's messaging), no Apple Events, clipboard, keychain,
     LaunchServices (`open`) or launchd, no hard links or reads through links to files outside, and no file watching
     outside.

  The **review copy** belongs to `_owreview`: it clones it in the sandbox from a git bundle of the commit and
  origin/main (it never opens the main checkout or its `.git`), with pnpm copied into the run from your corepack
  cache, and installs its dependencies there, offline, from its own pnpm store in `/private/var/ow-review` (the
  branch's `.pnpmfile.cjs` and install scripts run as `_owreview`, boxed in). `--fetch` fills that store with
  origin/main's pnpm in a sandbox of its own, in a folder that holds only the commit's lockfile, as checked, and a
  bare `package.json`: it never reads the branch's settings, `.npmrc`, pnpmfile or other lockfiles (the npm registry
  named on the command line, branch lockfiles off, no scripts, no self-managed pnpm version; it reads its folder, pnpm
  and the store, and writes the store). Its only way out is `.claude/tools/registry-proxy.mjs`, which `prepare` runs
  as you for the fetch: an HTTPS proxy on localhost that tunnels to `registry.npmjs.org:443` and refuses any other
  host, port or plain HTTP; the fetch's sandbox has no DNS and may reach only that port. So whatever a lockfile
  names, pnpm can download only from the registry (TLS end to end, each package checked against its integrity). As a
  second layer, the lockfile is refused unless it is the plain form pnpm writes: a 9.0 lockfile, no comments,
  escapes, anchors, tags, explicit keys (`?`), lines starting with `:`, other line breaks or indentation but spaces,
  bare top-level keys, each package only the fields pnpm writes for a registry package with one registry integrity as
  its resolution, and no `resolution` or `tarball` key anywhere else (a dependency named exactly `tarball` or
  `resolution` is refused too). The
  install then runs every build from an empty `node_modules`, and a copy with a build still pending is never marked
  ready. Every `prepare` and `remove` first stops all of `_owreview`'s processes
  (each one frozen by pid until no new one appears, so a chain that keeps forking can't outrun it, then `kill -9 -1`
  as that user, repeated until none is left) and deletes its System V shared memory and semaphores (they outlive
  their processes, and 32 segments is the system's limit; the tests' Postgres keeps its dynamic shared memory as a
  file in its data folder, as POSIX memory can't be listed). `_owreview` deletes its own files, undoing the flags,
  modes and ACLs it may have set, item by item and top down when the quick way can't (a locked file in a closed
  folder). `remove` runs as soon as both reports are in. The agents have Bash and Read only, and Read (run by Claude Code
  as you, outside the sandbox) opens nothing but the agent's own saved tool outputs: one exact, existing plain file
  in its session's `tool-results/`, spelled exactly (plain ASCII, no spaces, `.` or `..`), reached without links;
  Grep and Glob are refused too, should they be given back. The agents read and search the copy, and the main
  checkout, through Bash. The main session prepares the copy, runs what needs the network
  (`gh`, `pnpm audit`), and before a PR checks the branch is still the prepared commit and the checkout clean
  (`verify`, against the commit the last `remove` took away). Tested with 31 escape attempts as `_owreview`
  (read-only probes, among them reading another process's environment with a `KERN_PROCARGS2` probe that is checked to
  work outside, signalling your processes, and `sudo`), plus fork chains and leaked shared memory. Checked by hand in
  round 3: a hard link from a build folder to a source or `.git` file is refused (Seatbelt checks the link's target
  too), and watching `/` gets no events. Round 1 (2026-12-07, allow-by-default) was held back; reviews round 2 to 5
  (2026-12-09 and 10) found the holes fixed here.
  **Left open:**
  - **localhost.** The tests need it (Postgres, HTTP servers on 127.0.0.1), and Seatbelt can't narrow it: a port deny
    after a wildcard localhost allow is ignored, and listing the 16k ephemeral ports doesn't compile. Whatever listens
    on 127.0.0.1 is reachable: the stack on port 3000 (sign-in needed; webhook URLs carry their own secret), the IDE
    bridge (token in a file `_owreview` can't read), DBeaver, and **any tunnel** (an IAP tunnel to the VM's SSH, the
    production database on `localhost:5433` from deploy.md; its `ow` superuser has had a random password from
    `ow-env` since 2026-12-10, PR #39, so `ow`/`ow` is refused, but a tunnel still offers production's logins to
    anything on localhost): open no tunnel from `prepare` until `remove`. `_owreview` can also listen on a free localhost
    port and pose as a service that isn't running (the dev database on 5433, say) to catch a client's password: start
    no local service, or a client of one that isn't running, from `prepare` until `remove`. The embedded
    Postgres no longer has a fixed password (`ow`/`ow` was a superuser anyone on localhost could use to run programs
    as you): tests get a random one per database, `pnpm dev:db` keeps its own in `.data/pg-password` (mode 600).
  - `file-read-metadata` is allowed everywhere (names, sizes and dates by exact path, where `_owreview` may pass; no
    contents or folder listings).
  - The guard and sandbox the agents run under are the checked-out ones: while reviewing a branch that doesn't change
    them, keep the main checkout on `main` (`prepare` warns when they differ from origin/main).
  - The two agents share the run's `home/`: one could leave files there that change the other's tools (not git's).
- **Guard holes closed on 2026-12-07** (found while reviewing that sandbox): docker global flags passing for the
  command (`docker -l info run …`; only `--debug` and `--log-level` are allowed before it), container `inspect` and
  `logs` (they show the stack's `.env` values), `gh api` short-flag groups (`-iXDELETE`, `-ftitle=x`), `gh auth
  status --show-token` in every form, `curl -H @file`, and more credential paths (`~/.ow-*token`, FileZilla, gh,
  kube, boto, shell history, session transcripts, OAuth client downloads, backups, the cloud check's results).
- **And on 2026-12-08** (second and third review rounds): `docker -v`/`--version` and `node`/`python -v` let any
  command or script after them through (now only alone). The home folder became an **allow-list**: only the repo, its
  main checkout and their worktrees can be read there (plus the agent's own saved tool outputs in this session's
  `~/.claude/projects/…/tool-results/`), and nothing at or above the home folder (`rg token /Users`, a glob like
  `/Users/optipl?/x`). Paths are resolved first: `..`, `//` and symlinks the way the kernel does (`link/..` included),
  letter case ignored (the Mac's disk ignores it: `cat .ENV`, `/users/optiply` were ways in), and only `~` and `~/`
  accepted (`~+`, `~-`, `~user` refused). Relative paths may not climb (`../x`); `cd`/`pushd` go only into the repo
  or the scratch space, and later relative paths are checked against the `cd` target too. grep/rg patterns are told
  apart from files in every spelling (`-eX`, `--regexp=X`, `-f FILE`); `rg -g` globs that could match `.env` are
  refused. Also refused: `~/.zsh_sessions` and every `~/.*_history`; variables that make git, less, node or the shell
  run or read something else (`GIT_DIR=`, `GIT_PAGER`, `NODE_OPTIONS`, `PAGER`, …) and `export` of them; `git grep
  -O`, `rg --pre`; `jq` `env`/`$ENV`/`import`/`-L`; `ps` with `e` (environments); `echo $UPPER_CASE` (except `HOME`,
  `PWD`, `PATH` and the like); readers that write (`uniq IN OUT`, `xxd -r`, `base64 -o`, `tree -o`, `less -o`, `file
  -C`); `pmset` other than `-g`. The `*_key` and `.pem`/`.key` name rules were dropped (they blocked searches for
  `api_key` and the repo's test certificates).
- **Round 4 (2026-12-08):** setting `TMPDIR`/`TMP`/`TEMP` is refused (a `> $TMPDIR/x` write counted as the scratch
  space, so it could overwrite the guard or plant a tool in `/opt/homebrew/bin`), as are `CDPATH`, `COMMAND_MODE`,
  `FPATH`, `PS4` and `XDG_*`, `env NAME=…` and `env -S`, loop variables named like those, `cd` with two words (zsh's
  `cd OLD NEW`) or a folder-stack entry, rg globs inside short groups (`-ng .env`, `-g=.env`) and `--type-add` (a
  type's globs reach hidden files too), `git grep -nO…`, any file name attached to a short option (`base64 -i.env`),
  jq `-f` and `env` past `--arg` values, and zsh's `$=NAME`. `cut` reads files again only inside the allow-list. The
  agent's own saved outputs are readable with the Read tool only, one exact file (the folder also holds the main
  session's outputs: no `cat`, Grep or listing). No longer refused: `git log -S'/Users/…'`, `rg -A 2 '~/…'`, jq
  filters that mention `env` as a string or key, and `ps -ef` (`-e` is `-A` on macOS; `-E` prints environments).
- **Round 5 (2026-12-10):** Read, Grep and Glob took `/System/Volumes/Data/../Data/Users/…` (the guard mapped the
  data volume's spelling before resolving, so `..` climbed from `/`) and `/.nofollow/…`, `/.resolve/<n>/…` (Claude
  Code's Read refused those two itself): now `..`, hidden top folders and `/System/Volumes/…` are refused, and the
  spelling is mapped only after resolving.
- **Round 6 (2026-12-10):** a space or tab in front of a path got Read, Grep and Glob past every check (Claude Code
  trims it; the guard saw a relative path in the repo), `--fetch` could be steered by the branch's pnpm settings
  (`mergeGitBranchLockfiles` and an unchecked `pnpm-lock.<name>.yaml`, `${VAR-…}` spellings of setting names), and a
  lockfile comment could hide a source. Rounds 2 to 6 each found another way the text check and what Claude Code or
  pnpm reads differ, so the cause went: the agents lost Grep and Glob and Read opens only their saved outputs (above),
  and the fetch reads only the checked lockfile. The cloud checker's guard also refuses spaces around a path and
  control characters. The tests' Postgres sets `dynamic_shared_memory_type=mmap` at initdb too (initdb had picked
  System V, which runs out with a few servers at once in the sandbox).
- **Round 7 (2026-12-10):** a YAML explicit key spread over two lines (`{? resolution` then `:{type: git, …}`) in a
  snapshot without a packages entry got past the lockfile check, and pnpm read it as a git source. Rounds 4 to 7 each
  found such a spelling, so the fetch's network went instead: it reaches only the registry proxy (above), and the
  lockfile check refuses explicit keys too. The agents are told not to run commands in the background (the output
  lands outside the sandbox) but to send long output to a file in the run's home.
- **Round 8 (2026-12-10):** no High or Medium findings. Hardened: every review-user process is stopped again right
  before the registry proxy starts (it accepts any local caller while it runs), and the install starts only once the
  proxy has exited; either side of a tunnel closing closes the other; `prepare` also warns when the proxy differs
  from origin/main; zsh's heredoc temp files go to the run's home (`TMPPREFIX`). `node --input-type=module -e` stays
  refused (plain `node -e` works).
- **The review guard is a guard against mistakes, not a wall.** It decides from the command's text which files will
  be read, and four review rounds kept finding new spellings that slip past it; the agents may also run `node -e`
  and the repo's tests, which read anything. Known and left to the OS sandbox above (deny-by-default, where macOS
  itself refuses the read): symlinks whose target doesn't exist yet when the command is checked, files read by code
  the agent runs, and spellings no round has found yet. Since 2026-12-09 that sandbox holds them for Bash; since
  round 6 the Read tool opens only the agent's own saved outputs, and Grep and Glob are refused.
- The static IP may cost ~$3.65 a month (see deploy.md); it is the largest item under the cap.
