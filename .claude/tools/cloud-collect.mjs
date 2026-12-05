#!/usr/bin/env node
// The cloud-security-checker agent's only command:
//   /usr/local/bin/node /Users/optiply/optiply-workflows/.claude/tools/cloud-collect.mjs   (absolute paths, no arguments)
// The agent's guard runs it only while this file's sha256 matches the one pinned in .claude/hooks/cloud-agent-guard.mjs.
//
// Runs a fixed list of read-only checks on the Google Cloud project optiply-workflows, every gcloud call as the
// read-only service account ow-cloud-checker (impersonated), and writes the results as JSON files in OUT for the agent
// to read. Takes no arguments and no input; gcloud runs without a shell (execFile), with prompts disabled, stdin closed
// and identity-changing environment variables removed. Changing what is collected means editing this file in a PR.
//
// OUT (~/.cache/ow-cloud-check, outside every scratch folder) is a directory of this user's, mode 700. Each run writes a
// fresh temporary folder next to it and swaps it in at the end, so a reader never sees two runs mixed. The previous
// results are removed when a run starts, so a run that fails or is stopped leaves nothing to mistake for current. Files:
// index.json (every check: file, ok, error, truncated), one file per plain check, and one *-detail.json per resource
// kind (an array of { name, …results }), so a resource's name can never overwrite another resource's file.

import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'

export const OUT = `${homedir()}/.cache/ow-cloud-check`
const PROJECT = 'optiply-workflows'
const CHECKER = 'ow-cloud-checker@optiply-workflows.iam.gserviceaccount.com'
const AS = [`--project=${PROJECT}`, `--impersonate-service-account=${CHECKER}`]
const IMP = [`--impersonate-service-account=${CHECKER}`]
const SITE = 'https://104-196-197-26.sslip.io'
const AUDIT = `logName="projects/${PROJECT}/logs/cloudaudit.googleapis.com%2Factivity"`
const LIMIT = 500
/** gcloud by its absolute path, so nothing earlier on PATH stands in for it. */
const GCLOUD = `${homedir()}/google-cloud-sdk/bin/gcloud`
/** The whole run stops starting gcloud calls after this long (the agent's Bash timeout is 10 minutes). */
const DEADLINE = Date.now() + 7 * 60_000

/** Methods worth seeing in the audit log whoever called them (substring match, case-insensitive). */
const SENSITIVE = [
  'SetIamPolicy',
  'setIamPermissions',
  'CreateServiceAccount',
  'UploadServiceAccountKey',
  'DisableServiceAccount',
  'firewalls',
  'CreateSecret',
  'AddSecretVersion',
  'SetMetadata',
  'setCommonInstanceMetadata',
  'setTags',
  'setServiceAccount',
  'setDeletionProtection',
  'instances.insert',
  'instances.delete',
  'EnableService',
  'DisableService',
  'CreateRole',
  'UpdateRole',
  'DeleteRole',
  'WorkloadIdentityPool',
  'storage.buckets.update',
  'storage.buckets.create',
  'storage.buckets.delete',
  'CreateSink',
  'UpdateSink',
  'DeleteSink',
  // Copies of production data: snapshots, images and disks made from ow-prod's disk.
  'createSnapshot',
  'snapshots.insert',
  'images.insert',
  'machineImages',
  'disks.insert',
  'attachDisk',
  'updateShieldedInstanceConfig',
  'routes.insert',
  'routes.delete',
  'DestroySecretVersion',
  'DisableSecretVersion',
  'EnableSecretVersion',
  // Audit logs kept or dropped: log buckets, views and exclusions.
  'CreateExclusion',
  'UpdateExclusion',
  'ConfigServiceV2.UpdateBucket',
  'ConfigServiceV2.DeleteBucket',
  'ConfigServiceV2.UpdateSettings',
  'ConfigServiceV2.CreateBucket',
  'ConfigServiceV2.CreateView',
  'ConfigServiceV2.UpdateView',
  'ConfigServiceV2.DeleteView',
  // Deletes that hide or break things: secrets, service accounts and their keys (DeleteServiceAccount covers both).
  'DeleteSecret',
  'UpdateSecret',
  'DeleteServiceAccount',
]

/** The checks whose lists are cut at LIMIT (the audit-log reads); the others return everything. */
const LIMITED = new Set(['audit-people-14d', 'audit-sensitive-30d'])

/** gcloud's environment: this user's, minus anything that changes its identity or output, and no prompts. */
function gcloudEnv() {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(CLOUDSDK_|GOOGLE_|BOTO_)/.test(k)) env[k] = v
  }
  env.CLOUDSDK_CORE_DISABLE_PROMPTS = '1'
  // System folders only: gcloud's wrapper looks for python3 on PATH, and this user's own folders come first there.
  env.PATH = '/usr/bin:/bin'
  return env
}

/** Runs gcloud with `args` and JSON output (no shell); resolves { ok, data, error }. */
function gcloud(args) {
  const timeout = Math.min(90_000, DEADLINE - Date.now())
  if (timeout < 5_000)
    return Promise.resolve({ ok: false, error: 'not run: the collection hit its 7-minute limit' })
  return new Promise((resolve) => {
    const child = execFile(
      GCLOUD,
      [...args, '--format=json', '--verbosity=error'],
      { env: gcloudEnv(), timeout, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err?.killed) {
          resolve({ ok: false, error: `gcloud timed out after ${Math.round(timeout / 1000)} s` })
          return
        }
        if (err) {
          const lines = (stderr || err.message).trim().split('\n')
          const at = Math.max(
            0,
            lines.findIndex((l) => /ERROR|denied|not enabled/i.test(l)),
          )
          resolve({ ok: false, error: lines.slice(at, at + 6).join('\n') })
          return
        }
        try {
          resolve({ ok: true, data: stdout.trim() ? JSON.parse(stdout) : [] })
        } catch {
          resolve({ ok: false, error: 'gcloud printed something that is not JSON' })
        }
      },
    )
    child.stdin?.end()
  })
}

/** A resource id safe to pass to gcloud: plain characters, never starting with `-`. */
const safeId = (id) => typeof id === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/.test(id)
const lastPart = (name) =>
  String(name ?? '')
    .split('/')
    .pop()

/** The plain checks: name → gcloud arguments. */
const CHECKS = {
  'scc-findings': [
    'scc',
    'findings',
    'list',
    `projects/${PROJECT}`,
    '--location=global',
    `--billing-project=${PROJECT}`,
    ...IMP,
    '--filter=state="ACTIVE"',
  ],
  'project-iam': ['projects', 'get-iam-policy', PROJECT, ...IMP],
  'project-info': ['compute', 'project-info', 'describe', ...AS],
  'firewall-rules': ['compute', 'firewall-rules', 'list', ...AS],
  instances: ['compute', 'instances', 'list', ...AS],
  'instance-ow-prod': ['compute', 'instances', 'describe', 'ow-prod', '--zone=us-east1-b', ...AS],
  'instance-ow-prod-iam': ['compute', 'instances', 'get-iam-policy', 'ow-prod', '--zone=us-east1-b', ...AS],
  disks: ['compute', 'disks', 'list', ...AS],
  snapshots: ['compute', 'snapshots', 'list', ...AS],
  addresses: ['compute', 'addresses', 'list', ...AS],
  'forwarding-rules': ['compute', 'forwarding-rules', 'list', ...AS],
  routers: ['compute', 'routers', 'list', ...AS],
  networks: ['compute', 'networks', 'list', ...AS],
  subnets: ['compute', 'networks', 'subnets', 'list', ...AS],
  'service-accounts': ['iam', 'service-accounts', 'list', ...AS],
  'custom-roles': ['iam', 'roles', 'list', ...AS],
  'wif-pools': ['iam', 'workload-identity-pools', 'list', '--location=global', ...AS],
  secrets: ['secrets', 'list', ...AS],
  buckets: ['storage', 'buckets', 'list', ...AS],
  repositories: ['artifacts', 'repositories', 'list', '--location=us-east1', ...AS],
  'images-ow': [
    'artifacts',
    'docker',
    'images',
    'list',
    `us-east1-docker.pkg.dev/${PROJECT}/ow`,
    '--include-tags',
    ...AS,
  ],
  services: ['services', 'list', '--enabled', ...AS],
  'log-sinks': ['logging', 'sinks', 'list', ...AS],
  'log-buckets': ['logging', 'buckets', 'list', ...AS],
  'log-views-default': ['logging', 'views', 'list', '--bucket=_Default', '--location=global', ...AS],
  routes: ['compute', 'routes', 'list', ...AS],
  'backup-plans': ['backup-dr', 'backup-plans', 'list', '--location=us-east1', ...AS],
  'backup-vaults': ['backup-dr', 'backup-vaults', 'list', '--location=us-east1', ...AS],
  'audit-people-14d': [
    'logging',
    'read',
    `${AUDIT} AND NOT protoPayload.authenticationInfo.principalEmail:"gserviceaccount.com"`,
    '--freshness=14d',
    `--limit=${LIMIT}`,
    ...AS,
  ],
  'audit-sensitive-30d': [
    'logging',
    'read',
    `${AUDIT} AND protoPayload.methodName:(${SENSITIVE.map((m) => `"${m}"`).join(' OR ')})`,
    '--freshness=30d',
    `--limit=${LIMIT}`,
    ...AS,
  ],
}

/** Runs `tasks` (functions returning promises) with at most `n` at a time, keeping their order. */
async function pool(tasks, n) {
  const results = []
  let next = 0
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < tasks.length) {
        const i = next++
        results[i] = await tasks[i]()
      }
    }),
  )
  return results
}

/** The site from outside: http should redirect to https, /health should answer 200. */
async function site() {
  const get = async (url) => {
    try {
      const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) })
      return { url, status: r.status, location: r.headers.get('location') }
    } catch (e) {
      return { url, error: String(e.message ?? e) }
    }
  }
  const http = await get(`${SITE.replace('https:', 'http:')}/`)
  const health = await get(`${SITE}/health`)
  const ok = http.status === 308 && String(http.location).startsWith(`${SITE}/`) && health.status === 200
  return {
    ok,
    data: [http, health],
    ...(ok ? {} : { error: 'the site is not as expected (http → https redirect, /health 200)' }),
  }
}

/** Throws unless `path` is a real directory (not a symlink) owned by this user with no access for others. */
function assertPrivateDir(path) {
  const st = lstatSync(path)
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${path} is not a plain directory`)
  if (st.uid !== process.getuid()) throw new Error(`${path} is not owned by this user`)
  if ((st.mode & 0o077) !== 0) throw new Error(`${path} is open to other users`)
}

/** Removes `path` (a folder of this run's, or a leftover of an earlier one) without following symlinks into it. */
const remove = (path) => rmSync(path, { recursive: true, force: true })

let tmp = null

async function main() {
  // ~/.cache (created private if missing).
  const parent = OUT.slice(0, OUT.lastIndexOf('/'))
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  if (lstatSync(parent).isSymbolicLink() || lstatSync(parent).uid !== process.getuid())
    throw new Error(`${parent} is not this user's own folder`)

  // The previous results and any leftovers of runs that failed: gone before anything else, so a failed or stopped
  // run leaves nothing that could pass for current results.
  const base = OUT.slice(parent.length + 1)
  // Another run still going (its temporary folder's pid is alive): stop rather than delete its work.
  for (const name of readdirSync(parent)) {
    const pid = Number(new RegExp(`^${base}\\.tmp-(\\d+)-`).exec(name)?.[1])
    if (!pid || pid === process.pid) continue
    try {
      process.kill(pid, 0)
    } catch {
      continue // gone: a leftover, removed below
    }
    throw new Error(`another collection is running (pid ${pid}); wait for it to finish, then run again`)
  }
  for (const name of readdirSync(parent)) {
    if (name === base || name.startsWith(`${base}.tmp-`) || name.startsWith(`${base}.old-`))
      remove(`${parent}/${name}`)
  }

  // A fresh temporary folder next to OUT.
  tmp = `${OUT}.tmp-${process.pid}-${Date.now()}`
  mkdirSync(tmp, { mode: 0o700 }) // not recursive: fails if anything is already there
  assertPrivateDir(tmp)

  const index = []
  const write = (file, data) =>
    writeFileSync(`${tmp}/${file}`, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  const save = (name, r) => {
    const file = `${name}.json`
    write(file, r.ok ? r.data : { error: r.error, ...(r.data ? { data: r.data } : {}) })
    const truncated = LIMITED.has(name) && r.ok && Array.isArray(r.data) && r.data.length >= LIMIT
    index.push({
      check: name,
      file,
      ok: r.ok,
      ...(truncated ? { truncated: true } : {}),
      ...(r.ok ? {} : { error: r.error }),
    })
  }

  save('auth', await gcloud(['auth', 'list']))
  const names = Object.keys(CHECKS)
  const results = await pool(
    names.map((n) => () => gcloud(CHECKS[n])),
    6,
  )
  for (const [i, n] of names.entries()) save(n, results[i])
  const list = (name) => {
    const r = results[names.indexOf(name)]
    return r.ok && Array.isArray(r.data) ? r.data : null
  }

  // Per-resource checks: one *-detail.json per kind, each an array of { name, ... }. Not run when the kind's list failed.
  const detail = async (kind, items, toChecks) => {
    if (!items) {
      const error = `not run: the ${kind} list failed`
      write(`${kind}-detail.json`, { error })
      index.push({ check: `${kind}-detail`, file: `${kind}-detail.json`, ok: false, error })
      return
    }
    const rows = await pool(
      items.map((item) => async () => {
        const { name, checks } = toChecks(item)
        if (!safeId(lastPart(name)))
          return { name: String(name), error: 'unexpected resource name: not checked' }
        const row = { name }
        for (const [key, args] of Object.entries(checks)) {
          const r = await gcloud(args)
          row[key] = r.ok ? r.data : { error: r.error }
        }
        return row
      }),
      6,
    )
    const failed = rows.filter((row) => row.error || Object.values(row).some((v) => v?.error))
    write(`${kind}-detail.json`, rows)
    index.push({
      check: `${kind}-detail`,
      file: `${kind}-detail.json`,
      ok: failed.length === 0,
      ...(failed.length
        ? { error: `${failed.length} of ${rows.length} failed: ${failed.map((f) => f.name).join(', ')}` }
        : {}),
    })
  }

  await detail('service-accounts', list('service-accounts'), (sa) => ({
    name: sa.email,
    checks: {
      iamPolicy: ['iam', 'service-accounts', 'get-iam-policy', sa.email, ...AS],
      userManagedKeys: [
        'iam',
        'service-accounts',
        'keys',
        'list',
        `--iam-account=${sa.email}`,
        '--managed-by=user',
        ...AS,
      ],
    },
  }))
  await detail('custom-roles', list('custom-roles'), (role) => ({
    name: role.name,
    checks: { role: ['iam', 'roles', 'describe', lastPart(role.name), ...AS] },
  }))
  await detail('wif-pools', list('wif-pools'), (p) => ({
    name: p.name,
    checks: {
      providers: [
        'iam',
        'workload-identity-pools',
        'providers',
        'list',
        `--workload-identity-pool=${lastPart(p.name)}`,
        '--location=global',
        ...AS,
      ],
    },
  }))
  await detail('secrets', list('secrets'), (s) => ({
    name: s.name,
    checks: {
      iamPolicy: ['secrets', 'get-iam-policy', String(s.name), ...AS],
      versions: ['secrets', 'versions', 'list', String(s.name), ...AS],
    },
  }))
  await detail('buckets', list('buckets'), (b) => {
    const id = b.name ?? String(b.storage_url ?? '').replace(/^gs:\/\/|\/$/g, '')
    return {
      name: id,
      checks: {
        bucket: ['storage', 'buckets', 'describe', `gs://${id}`, ...AS],
        iamPolicy: ['storage', 'buckets', 'get-iam-policy', `gs://${id}`, ...AS],
      },
    }
  })
  await detail('repositories', list('repositories'), (r) => ({
    name: r.name,
    checks: {
      repository: ['artifacts', 'repositories', 'describe', String(r.name), ...IMP],
      iamPolicy: ['artifacts', 'repositories', 'get-iam-policy', String(r.name), ...IMP],
    },
  }))

  save('site', await site())
  write('index.json', { collectedAt: new Date().toISOString(), out: OUT, checks: index })

  // Swap the new folder in. OUT was removed at the start; if it is back, another run finished meanwhile.
  try {
    renameSync(tmp, OUT)
  } catch (e) {
    throw new Error(
      `could not put the results in place (${e.code ?? e.message}): another run at the same time? Run it again`,
    )
  }
  tmp = null

  const failed = index.filter((c) => !c.ok)
  const truncated = index.filter((c) => c.truncated)
  process.stdout.write(`Collected ${index.length} checks into ${OUT} (index: ${OUT}/index.json).\n`)
  if (truncated.length)
    process.stdout.write(`Cut at ${LIMIT} entries: ${truncated.map((c) => c.check).join(', ')}\n`)
  process.stdout.write(
    failed.length
      ? `Failed (${failed.length}):\n${failed.map((c) => `- ${c.check}: ${String(c.error).split('\n')[0]}`).join('\n')}\n`
      : 'All checks succeeded.\n',
  )
}

main()
  .catch((e) => {
    process.stderr.write(
      `cloud-collect failed: ${e.message ?? e}\nNo results were written: report the failure, not old results.\n`,
    )
    process.exitCode = 1
  })
  .finally(() => {
    if (tmp) remove(tmp)
  })
