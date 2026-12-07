# Cloud security: checks, baseline and fixes

The Google Cloud project **`optiply-workflows`** holds production (the VM `ow-prod`, its secrets, backups and
images). This project handles **sensitive information**: the goal is a high level of security at all times, inside
the **€5 a month cap** (see [deploy.md](deploy.md)).

This page is the **baseline**: the state we agreed on, and every security finding we accepted with its reason and
review date. The `cloud-security-checker` agent (`.claude/agents/cloud-security-checker.md`) compares the live
project against it and reports what differs. Set up in session 69 (2026-12-05).

## How to run it

Ask Claude Code: "run the cloud security checker" (or "check the cloud alerts").

- It needs a live gcloud sign-in. If it reports "Reauthentication failed", run `gcloud auth login` and ask again.
- It is **report only**, with three layers:
  1. **A read-only identity.** Every gcloud call runs as the service account `ow-cloud-checker` (impersonated; no
     key file). Its custom role `owCloudChecker` holds only list/get/getIamPolicy permissions on the resources below
     (62 on 2026-12-05, including image listing in Artifact Registry: names and tags, not contents),
     plus `logging.viewAccessor` limited by an IAM condition to the `_Required` log bucket's `_AllLogs` view (Admin
     Activity and System Event audit logs). Tested 2026-12-05: Google **denies** it the `ow-env` value, the backup
     objects, application logs and writes.
  2. **One fixed, reviewed script, no free-form commands.** The agent's only command is
     `/usr/local/bin/node /Users/optiply/optiply-workflows/.claude/tools/cloud-collect.mjs` (absolute paths, no arguments: a relative
     path would run whatever is in the current folder, and `node` from PATH could be one of this user's). The guard
     runs it only while the script's sha256 is the one pinned in the guard, so a script changed outside a reviewed PR
     (by a person, a tool or an agent) is not run; changing the script means pinning its new hash in the same PR (a
     test fails until then). The script calls gcloud by its absolute path with only the system folders on PATH, and
     the hook itself runs on `/usr/local/bin/node` too. The script runs every check as `ow-cloud-checker` (gcloud without a shell, prompts off, stdin
     closed) and writes the results to `~/.cache/ow-cloud-check/` (mode 700, files 600; not under `/tmp`, where the
     review agents may write). A run removes the previous results first and swaps its own in at the end, so a run that
     fails or is stopped leaves nothing that could pass for current; its temporary folder is removed too. The whole
     run stops starting gcloud calls after 7 minutes. The two audit-log reads stop at 500 entries and say so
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
  - `ow-cloud-checker` (this check, impersonated, keyless): custom `owCloudChecker` and the conditioned
    `logging.viewAccessor` (see "How to run it"). Token creator: exactly one owner (the one who set it up).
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
  `_Default` only. No exclusions; the audit check lists bucket, view and exclusion changes.
- Log sinks: only Google's two, `_Required` (Admin Activity, System Event and Access Transparency audit logs) and
  `_Default` (everything else, including data access), each into the bucket of the same name in this project, with
  Google's standard filters. Another sink (logs copied out of the project) or a `_Default` filter that leaves out
  `data_access`: **High**.
- **Data Access, DATA_READ, for `secretmanager.googleapis.com` and `storage.googleapis.com`** (since 2026-12-05):
  every read of a secret value and of a bucket object is logged in the `_Default` bucket (30 days). Expected readers:
  `ow-vm-prod` (the deploy reads `ow-env`, the backup job writes and lists) and `ow-builder` (reads the build source in `optiply-workflows_cloudbuild`). Anyone
  else reading `ow-env` or a backup: **High**. Owners see these in Logs Explorer; `ow-cloud-checker` can't read the
  `_Default` bucket yet (it would need a log view limited to `data_access`).

### Keys and secrets

- User-managed service account keys: **only** `ecd4bf58…` on `sdk-index-reader` (created 2026-11-16). Any other key
  on any account: report it as High.
- Secrets: `ow-env` (accessor: `ow-vm-prod` only; version 4 since 2026-12-02) and `ow-db-readonly` (no accessors;
  owners only). Any other accessor: report it as High.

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
vaults. The check's `backup-plans` and `backup-vaults` calls now fail with "API not enabled" (SERVICE_DISABLED):
that is the expected state, not a failed check. The API enabled again: report it. A newly enabled paid API (Cloud NAT, Cloud Armor, SCC Premium, Cloud SQL, …) is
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
- **The check trusts this user's own gcloud and its settings.** The script and `node` are pinned, but gcloud
  (`~/google-cloud-sdk`), its settings and its own Python environment (`~/.config/gcloud`, `virtenv/`) belong to the
  user, so anything running as the user
  could change them; and gcloud signs in as the user (an owner) to impersonate the account. Proposed (F): a separate
  gcloud settings folder for the check whose only credential can do nothing but impersonate `ow-cloud-checker`.
  Waiting on the user (it changes how the check signs in).
- **The review agents can run `node -e`** (inline code) by design, so their guard is not a hard wall: anything they
  can be tricked into running could change files as the user. Proposed: Claude Code's OS sandbox for the review
  agents, with writes allowed only to their scratch folders. Waiting on the user.
- The static IP may cost ~$3.65 a month (see deploy.md); it is the largest item under the cap.
