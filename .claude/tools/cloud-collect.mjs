#!/usr/bin/env node
// The cloud-security-checker agent's only command:
//   /usr/local/bin/node /Users/optiply/optiply-workflows/.claude/tools/cloud-collect.mjs   (absolute paths, no arguments)
// The agent's guard runs it only while this file's sha256 matches the one pinned in .claude/hooks/cloud-agent-guard.mjs.
//
// Runs a fixed list of read-only checks on the Google Cloud project optiply-workflows, every gcloud call as the
// read-only service account ow-cloud-checker, and writes the results as JSON files in OUT for the agent to read. Takes no
// arguments and no input; gcloud runs without a shell (execFile), with prompts disabled, stdin closed and
// identity-changing environment variables removed. Changing what is collected means editing this file in a PR.
//
// Its own sign-in per run (F, 2026-12-07), never the user's gcloud and nothing long-lived stored: each run opens the
// browser for a Google sign-in of the user's that asks only for the `iam` scope (through the project's Desktop OAuth
// client in CLIENT; online access, so no refresh token), keeps the access token in memory, asks the IAM Credentials API
// for a 15-minute ow-cloud-checker token, and revokes the user's token at once. gcloud then runs with only the checker's
// token (an access token file in a private folder, removed when the run ends), in a settings folder of its own
// (GCLOUD_CONFIG) and with a pinned Python, so the user's gcloud settings, credentials and Python environment
// (~/.config/gcloud, virtenv) play no part. A grant with any wider scope is refused. (A stored iam sign-in was tried and
// dropped: the iam scope also opens the IAM API with the user's rights, so a stolen copy could take over every service
// account.) See docs/runbooks/cloud-security.md, "How to run it".
//
// OUT (~/.cache/ow-cloud-check, outside every scratch folder) is a directory of this user's, mode 700. Each run writes a
// fresh temporary folder next to it and swaps it in at the end, so a reader never sees two runs mixed. The previous
// results are removed when a run starts, so a run that fails or is stopped leaves nothing to mistake for current. Files:
// index.json (every check: file, ok, error, truncated), one file per plain check, and one *-detail.json per resource
// kind (an array of { name, …results }), so a resource's name can never overwrite another resource's file.

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'

export const OUT = `${homedir()}/.cache/ow-cloud-check`
const PROJECT = 'optiply-workflows'
const CHECKER = 'ow-cloud-checker@optiply-workflows.iam.gserviceaccount.com'
const AS = [`--project=${PROJECT}`]
const IMP = []
/** The check's own folder: the OAuth client, gcloud's settings for the check, and each run's token (removed after). */
export const CHECK_HOME = `${homedir()}/.config/ow-cloud-check`
/** The project's Desktop OAuth client (downloaded from the console; a Desktop client's secret is not secret). */
const CLIENT = `${CHECK_HOME}/client.json`
const GCLOUD_CONFIG = `${CHECK_HOME}/gcloud`
/** The sign-in asks for these and refuses a grant with more: `iam` is what asking for the checker's token needs. */
const IAM_SCOPE = 'https://www.googleapis.com/auth/iam'
const SIGN_IN_SCOPES = ['openid', 'https://www.googleapis.com/auth/userinfo.email', IAM_SCOPE]
/** How long the run waits for the browser sign-in. */
const SIGN_IN_MS = 2 * 60_000
/** A system Python (root's, not the user's virtenv): gcloud storage and artifacts need 3.10+, macOS ships 3.9. */
const PYTHON = '/Library/Frameworks/Python.framework/Versions/3.13/bin/python3.13'
const SITE = 'https://104-196-197-26.sslip.io'
const AUDIT = `logName="projects/${PROJECT}/logs/cloudaudit.googleapis.com%2Factivity"`
const LIMIT = 500
/** gcloud by its absolute path, so nothing earlier on PATH stands in for it. */
const GCLOUD = `${homedir()}/google-cloud-sdk/bin/gcloud`
/**
 * The run stops starting gcloud calls 6 minutes after the checker's token: worst case sign-in 2, code exchange 0.33 and
 * the checker's token 0.33 (20 s each), gcloud 6 (the 10 s revoke falls inside it), the site check 0.5 (two 15 s
 * fetches): about 9.2 minutes, inside the agent's 10-minute Bash timeout with about 50 s to spare.
 */
const GCLOUD_WINDOW_MS = 6 * 60_000
let DEADLINE = Date.now() + 2.7 * 60_000 + GCLOUD_WINDOW_MS
/** Where the data-access audit logs are read: a view on _Default the checker may read, holding no BigQuery logs. */
const DATA_ACCESS = [
  '--bucket=_Default',
  '--location=global',
  '--view=ow-data-access',
  `--limit=${LIMIT}`,
  ...AS,
]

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
const LIMITED = new Set([
  'audit-people-14d',
  'audit-sensitive-30d',
  'data-access-secrets-storage-30d',
  'data-access-tokens-14d',
  'ssh-people-14d',
])

/** This run's token file (in a private folder of its own, removed when the run ends). */
let tokenDir = null
let tokenFile = null
/** The user's iam token while it is live (revoked in checkerToken's finally, or by the signal handler). */
let userToken = null
let revoking = null
/** gcloud processes still running (stopped when the run is). */
const children = new Set()
/** Set by the signal handler: no new gcloud calls or token files from then on. */
let stopping = false

/** gcloud's environment: this user's, minus anything that changes its identity or output, and no prompts. */
function gcloudEnv() {
  // An allow-list, not the user's environment: no PYTHONPATH, VIRTUAL_ENV, proxies or CLOUDSDK_ settings of theirs.
  const env = {}
  for (const k of ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ'])
    if (process.env[k] !== undefined) env[k] = process.env[k]
  env.CLOUDSDK_CORE_DISABLE_PROMPTS = '1'
  env.CLOUDSDK_CORE_DISABLE_USAGE_REPORTING = 'true'
  // Python isolated: no site packages, no PYTHON* variables (gcloud brings its own libraries).
  env.CLOUDSDK_PYTHON_ARGS = '-S -I'
  // The check's own settings folder and only the checker's token: nothing of the user's gcloud sign-in is used.
  env.CLOUDSDK_CONFIG = GCLOUD_CONFIG
  env.CLOUDSDK_AUTH_ACCESS_TOKEN_FILE = tokenFile
  env.CLOUDSDK_PYTHON = PYTHON
  // System folders only: nothing of this user's (earlier on PATH) stands in for a program gcloud starts.
  env.PATH = '/usr/bin:/bin'
  return env
}

/** Runs gcloud with `args` and JSON output (no shell); resolves { ok, data, error }. */
function gcloud(args) {
  if (stopping) return Promise.resolve({ ok: false, error: 'not run: the collection was stopped' })
  const timeout = Math.min(90_000, DEADLINE - Date.now())
  if (timeout < 5_000)
    return Promise.resolve({
      ok: false,
      error: 'not run: the collection hit its limit (6 minutes after the sign-in)',
    })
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
    children.add(child)
    child.on('exit', () => children.delete(child))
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
  // Who read a secret value or a bucket object (DATA_READ for Secret Manager and Storage since 2026-12-05).
  'data-access-secrets-storage-30d': [
    'logging',
    'read',
    'protoPayload.serviceName=("secretmanager.googleapis.com" OR "storage.googleapis.com")',
    '--freshness=30d',
    ...DATA_ACCESS,
  ],
  // Who asked for a service account's token, and for which account (the check's own runs included).
  'data-access-tokens-14d': [
    'logging',
    'read',
    'protoPayload.serviceName="iamcredentials.googleapis.com"',
    '--freshness=14d',
    ...DATA_ACCESS,
  ],
  // SSH sign-ins to the VM by people (deploys are service accounts; the VM's own OS Login checks name no one).
  'ssh-people-14d': [
    'logging',
    'read',
    'protoPayload.serviceName="oslogin.googleapis.com" AND protoPayload.authenticationInfo.principalEmail:"@" AND NOT protoPayload.authenticationInfo.principalEmail:"gserviceaccount.com"',
    '--freshness=14d',
    ...DATA_ACCESS,
  ],
}

/** Throws unless `path` is a plain file (not a symlink) of this user's that no one else can read. */
function assertPrivateFile(path) {
  const st = lstatSync(path)
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`${path} is not a plain file`)
  if (st.uid !== process.getuid()) throw new Error(`${path} is not owned by this user`)
  if ((st.mode & 0o077) !== 0) throw new Error(`${path} is open to other users (chmod 600 it)`)
}

/** POSTs `body` to `url` and returns the JSON answer; throws with Google's error (never the request) when refused. */
async function post(url, body, headers, what) {
  let r
  try {
    r = await fetch(url, { method: 'POST', body, headers, signal: AbortSignal.timeout(20_000) })
  } catch (e) {
    throw new Error(`${what}: no answer (${e.message ?? e})`)
  }
  const json = await r.json().catch(() => ({}))
  if (!r.ok) {
    const why = json.error_description ?? json.error?.message ?? json.error ?? `HTTP ${r.status}`
    throw new Error(`${what} was refused (${String(why).slice(0, 200)})`)
  }
  return json
}

/**
 * The user's sign-in for this run: the browser opens Google's sign-in for the iam scope only (PKCE, a one-time state, a
 * loopback port, online access: no refresh token). Resolves the token answer; nothing is written.
 */
function browserSignIn(client) {
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const state = randomBytes(24).toString('base64url')
  return new Promise((resolve, reject) => {
    const server = createServer()
    let settled = false
    let exchanging = false
    const done = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      server.close()
      fn(value)
    }
    const timer = setTimeout(
      () => done(reject, new Error('no sign-in in the browser within 2 minutes: run the check again')),
      SIGN_IN_MS,
    )
    // Once the exchange runs, it decides: a late server error must not settle first and orphan the token.
    server.on('error', (e) => {
      if (!exchanging) done(reject, e)
    })
    server.listen(0, '127.0.0.1', () => {
      const redirect = `http://127.0.0.1:${server.address().port}/`
      const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: redirect,
        response_type: 'code',
        scope: SIGN_IN_SCOPES.join(' '),
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        access_type: 'online',
        // The account chooser every time: a sign-in never goes through without the user seeing it.
        prompt: 'select_account',
      })}`
      process.stdout.write('Sign in in the browser (Google, iam scope only) for this run.\n')
      execFile('/usr/bin/open', [url], () => {})
      server.on('request', async (req, res) => {
        const q = new URL(req.url ?? '/', redirect).searchParams
        const reply = (status, text) => {
          res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(text)
        }
        if (!q.has('code') && !q.has('error')) return reply(404, 'Not found')
        if (settled || exchanging) return reply(409, 'This sign-in is already used: run the check again.')
        if (q.get('state') !== state) return reply(400, 'Wrong state: run the check again.')
        if (q.get('error')) {
          reply(400, 'Sign-in refused. You can close this tab.')
          return done(reject, new Error(`the sign-in was refused (${q.get('error')})`))
        }
        // From here the exchange decides: the 2-minute timer can't reject while a token may still come back un-revoked.
        exchanging = true
        clearTimeout(timer)
        try {
          const token = await post(
            'https://oauth2.googleapis.com/token',
            new URLSearchParams({
              grant_type: 'authorization_code',
              code: q.get('code'),
              client_id: client.client_id,
              client_secret: client.client_secret,
              redirect_uri: redirect,
              code_verifier: verifier,
            }),
            { 'content-type': 'application/x-www-form-urlencoded' },
            'the sign-in code exchange',
          )
          // Held at module level at once, so a stop (signal) from here on still revokes it.
          if (typeof token.access_token === 'string') userToken = token.access_token
          reply(200, 'Signed in for this cloud security check. You can close this tab.')
          done(resolve, token)
        } catch (e) {
          reply(500, 'Sign-in failed. You can close this tab.')
          done(reject, e)
        }
      })
    })
  })
}

/**
 * Revokes the user's iam token (once; later calls share the answer). Resolves true when revoked or there is none.
 */
function revokeUser(ms = 10_000) {
  if (!userToken) return revoking ?? Promise.resolve(true)
  const token = userToken
  revoking ??= fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
    signal: AbortSignal.timeout(ms),
  })
    .then((r) => r.ok)
    .catch(() => false)
    .then((ok) => {
      if (ok) userToken = null
      else
        process.stderr.write(
          "Warning: revoking this run's sign-in failed; it expires within the hour (Google Account → Security → Third-party connections removes it now).\n",
        )
      return ok
    })
  return revoking
}

/**
 * The checker's 15-minute token for this run: the user signs in (iam scope only), that token asks the IAM Credentials
 * API for ow-cloud-checker's token and is revoked at once. Returns what the auth record shows (never a token).
 */
async function checkerToken() {
  let record = null
  let client
  try {
    assertPrivateDir(CHECK_HOME)
    assertPrivateFile(CLIENT)
    client = JSON.parse(readFileSync(CLIENT, 'utf8')).installed
  } catch (e) {
    throw new Error(
      `the check's OAuth client (${CLIENT}) is missing, not private or not readable (${e.message}): see the runbook, "How to run it"`,
    )
  }
  if (!client?.client_id || !client.client_secret)
    throw new Error(`${CLIENT} is not a "Desktop app" OAuth client: see the runbook, "How to run it"`)
  // Token folders left by runs that were stopped (their tokens have expired; removed all the same).
  for (const entry of readdirSync(CHECK_HOME, { withFileTypes: true }))
    if (entry.isDirectory() && entry.name.startsWith('run-')) remove(`${CHECK_HOME}/${entry.name}`)

  let user
  try {
    user = await browserSignIn(client)
  } catch (e) {
    await revokeUser()
    throw e
  }
  let result = null
  try {
    const scopes = String(user.scope ?? '')
      .split(/\s+/)
      .filter(Boolean)
    const wider = scopes.filter((sc) => !SIGN_IN_SCOPES.includes(sc))
    if (!scopes.includes(IAM_SCOPE) || wider.length)
      throw new Error(`the sign-in must hold only the iam scope, it holds ${scopes.join(', ') || 'none'}`)
    const sa = await post(
      `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${CHECKER}:generateAccessToken`,
      JSON.stringify({ scope: ['https://www.googleapis.com/auth/cloud-platform'], lifetime: '900s' }),
      { authorization: `Bearer ${user.access_token}`, 'content-type': 'application/json' },
      `asking for ${CHECKER}'s token`,
    )
    if (typeof sa.accessToken !== 'string' || !sa.accessToken) throw new Error(`no token for ${CHECKER}`)
    // Stopped while that request ran: no token file (the signal handler may already have run its cleanup).
    if (stopping) throw new Error('stopped')
    mkdirSync(GCLOUD_CONFIG, { recursive: true, mode: 0o700 })
    assertPrivateDir(GCLOUD_CONFIG)
    tokenDir = mkdtempSync(`${CHECK_HOME}/run-`)
    chmodSync(tokenDir, 0o700)
    assertPrivateDir(tokenDir)
    tokenFile = `${tokenDir}/token`
    writeFileSync(tokenFile, sa.accessToken, { mode: 0o600, flag: 'wx' })
    DEADLINE = Date.now() + GCLOUD_WINDOW_MS
    record = { signIn: 'per run (iam scope only)', scopes, as: CHECKER, expires: sa.expireTime }
    result = { ok: true, data: record }
    return result
  } finally {
    // The user's token can do more than ask for the checker's (the iam scope opens the IAM API): gone at once.
    const revoked = await revokeUser()
    if (record) record.userTokenRevoked = revoked
    // A failed revoke is a failed check (the summary lists it), not only a warning.
    if (result && !revoked) {
      result.ok = false
      result.error = "revoking the user's sign-in failed: it stays valid for up to an hour"
    }
  }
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

  save('auth', await checkerToken())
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

// Stopped (the agent's timeout, Ctrl-C): stop gcloud, remove this run's token and half-written results, and revoke the
// user's sign-in if it is still live (5 s at most), before exiting. A SIGKILL skips this: the checker's token file then
// stays until the next run removes it (it expires 15 minutes after it was made).
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    for (const child of children) child.kill('SIGTERM')
    if (tmp) remove(tmp)
    if (tokenDir) remove(tokenDir)
    // At most 5 s, even when the revoke already running (10 s timeout) is the one awaited.
    Promise.race([
      revokeUser(5_000),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 5_000)),
    ]).then((r) => {
      // revokeUser warns itself when it fails; when the 5 s ran out first, nothing has said so yet.
      if (r === 'timeout' && userToken)
        process.stderr.write(
          "Warning: revoking this run's sign-in did not finish; it expires within the hour (Google Account → Security → Third-party connections removes it now).\n",
        )
      if (tokenDir) remove(tokenDir) // written while the revoke ran
      process.stderr.write(`cloud-collect stopped (${signal}): no results were written.\n`)
      process.exit(1)
    })
  })

main()
  .catch((e) => {
    process.stderr.write(
      `cloud-collect failed: ${e.message ?? e}\nNo results were written: report the failure, not old results.\n`,
    )
    process.exitCode = 1
  })
  .finally(() => {
    if (tmp) remove(tmp)
    if (tokenDir) remove(tokenDir)
  })
