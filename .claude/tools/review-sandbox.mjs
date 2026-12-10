#!/usr/bin/env node
// The review agents' OS sandbox: a separate macOS user and Seatbelt, deny-by-default. See docs/runbooks/cloud-security.md,
// "Weak spots".
//
// The review guard (.claude/hooks/review-agent-guard.mjs) decides from a command's text whether it reads or writes;
// it is a guard against mistakes, not a wall. This is the wall: every Bash command the guard lets through runs here,
// with two layers:
//
// 1. As the user _owreview (made once by review-user-setup.sh; `sudo -n -u _owreview`, allowed by one sudoers rule):
//    not the user's account, not in staff. The kernel keeps it out of the user's home folder, the user's processes
//    (their arguments and environment, signals) and their shared memory, whatever Seatbelt allows.
// 2. In a Seatbelt profile that denies everything not listed below:
//    - reads: this run's folder (the review copy, its home, the pnpm and git the main session staged there), the system
//      and node;
//    - writes: only this run's home/ and the copy's build output and caches (node_modules, dist, .turbo, coverage,
//      *.tsbuildinfo): the copy's sources and .git stay as the commit has them;
//    - network: none, except localhost (the tests start Postgres and HTTP servers on 127.0.0.1; Seatbelt can't allow
//      only the ports they open, so local services are reachable: see the runbook). No DNS, no Unix sockets, no Apple
//      Events, clipboard, keychain, LaunchServices or launchd;
//    - a clean environment (env -i), git without global or system settings.
//
// The copy belongs to _owreview: it clones it, in the sandbox, from a git bundle of the commit and origin/main (it
// never reads the main checkout or its .git), and installs its dependencies there, offline, from its own pnpm store
// (in its home; `--fetch` fills it from the registry with origin/main's pnpm, in a sandbox of its own that reaches
// only the npm registry, through registry-proxy.mjs, reads only the checked lockfile and writes only the store). So
// the branch's .pnpmfile.cjs and install scripts run as _owreview, boxed in.
//
// Each `prepare` makes a new run folder with a random name, after stopping every _owreview process: a process left
// running by an earlier run (nothing stops a sandboxed command from leaving one) is gone, and its profile allowed only
// its own, older folder anyway.
//
// The main session (not the agents) runs, before starting the agents and before opening the PR:
//   node .claude/tools/review-sandbox.mjs prepare [REF] [--fetch]   a copy of REF (default HEAD) for the agents
//   node .claude/tools/review-sandbox.mjs verify [REF]              REF is the prepared commit; the checkout is clean
//   node .claude/tools/review-sandbox.mjs remove                    stop _owreview's processes, delete the copy
// It never runs git in the copy and never runs the copy's code itself.
//
// Test: node --test .claude/hooks/review-sandbox.test.mjs

import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'
const SUDO = '/usr/bin/sudo'

/** The user the sandboxed commands run as, its home and its pnpm store (made by review-user-setup.sh). */
export const REVIEW_USER = '_owreview'
export const REVIEW_HOME = '/private/var/ow-review'
export const STORE = `${REVIEW_HOME}/pnpm-store`
const SETUP = 'sudo .claude/tools/review-user-setup.sh'

/** The review folder: outside the home folder, the user's own and private (checked), cleared at each reboot. */
export const REVIEW_ROOT = `/private/tmp/ow-review-${userInfo().uid}`

/** The environment variable that marks the sandbox's processes. */
export const MARK = 'OW_REVIEW_RUN'

/** True in a sandboxed command (the tests that need the sandbox skip there: it can't nest). */
export const inReviewSandbox = () => Boolean(process.env[MARK]) || userInfo().username === REVIEW_USER

const HOME = homedir()
/** The checkout this file belongs to (the main session's). */
const REPO = posix.resolve(posix.dirname(fileURLToPath(import.meta.url)), '../..')
/** node, for the pnpm shim: a system install every user can run. */
const NODE = process.execPath

/** A run's parts: wt, home and fetch are _owreview's; bin, corepack, src.bundle and pnpm-lock.yaml (the lockfile a
 * fetch reads, as checked) the main session's. */
export function layout(run) {
  return {
    run,
    wt: `${run}/wt`,
    home: `${run}/home`,
    tmp: `${run}/home/tmp`,
    fetch: `${run}/fetch`,
    bin: `${run}/bin`,
    corepack: `${run}/corepack`,
    bundle: `${run}/src.bundle`,
    lock: `${run}/pnpm-lock.yaml`,
    project: `${run}/fetch/project`,
  }
}

/** Why `dir` can't be trusted (missing, not a plain folder, not ours, open to others by its mode), or null. */
export function folderProblem(dir) {
  let st
  try {
    st = lstatSync(dir)
  } catch {
    return `${dir} is missing`
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return `${dir} is not a plain folder`
  if (st.uid !== userInfo().uid) return `${dir} belongs to another user`
  if ((st.mode & 0o077) !== 0)
    return `${dir} can be opened by other users (mode ${(st.mode & 0o777).toString(8)})`
  return null
}

/**
 * The prepared copy ({ sha, ref, run, installed, preparedAt }) when the review folder, its state and its run folder
 * can be trusted and the install finished; else { problem }.
 */
export function readState(root = REVIEW_ROOT) {
  const problem = folderProblem(root)
  if (problem)
    return {
      problem: problem.endsWith('is missing') ? `the review copy isn't prepared (${problem})` : problem,
    }
  let state
  try {
    state = JSON.parse(readFileSync(`${root}/state.json`, 'utf8'))
  } catch {
    return { problem: `the review copy in ${root} has no state: prepare it again` }
  }
  if (typeof state?.sha !== 'string' || typeof state.run !== 'string')
    return { problem: `the review copy's state in ${root} is incomplete: prepare it again` }
  if (state.installed !== true)
    return { problem: "the review copy's install didn't finish: prepare it again" }
  if (posix.dirname(state.run) !== root || !/^run-[0-9a-f]{16}$/.test(posix.basename(state.run)))
    return { problem: `the review copy's run folder isn't in ${root}` }
  const runProblem = folderProblem(state.run)
  if (runProblem) return { problem: runProblem }
  return state
}

/** A literal path for a Seatbelt profile (quotes, backslashes and line breaks are refused: they'd change it). */
function sb(p) {
  if (!/^\/[^"\\\n\r\0]*$/.test(p))
    throw new Error(`a path the sandbox profile can't hold: ${JSON.stringify(p)}`)
  return `"${p}"`
}

/** `p` as a Seatbelt regex prefix (every regex character escaped). */
const rx = (p) => sb(p) && p.replace(/[.^$*+?()[\]{}|\\/]/g, (c) => `\\${c}`)

/** Build output and caches in the copy: the only places in it commands may write. */
const BUILD_DIRS = '(node_modules|dist|\\.turbo|coverage|\\.vite|test-results|playwright-report)'

const SYSTEM_READS = [
  '(literal "/") (literal "/etc") (literal "/var") (literal "/tmp")',
  '(subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System")',
  '(subpath "/Library/Developer/CommandLineTools")',
  '(subpath "/private/etc") (subpath "/private/var/db/timezone") (subpath "/private/var/db/dyld")',
  '(literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom")',
  '(literal "/dev/dtracehelper")',
]

/**
 * The Seatbelt profile. `mode`:
 * - 'agent': the agents' commands (reads the run; writes its home and the copy's build output; localhost);
 * - 'install': + reading the pnpm store and writing its projects/ list;
 * - 'fetch': its own folder (the checked lockfile alone), pnpm and the store; the network only to the registry
 *   proxy's port on localhost (`proxyPort`), no DNS;
 * - 'own': the run's own folders, whole (the clone, and their removal); no network;
 * - 'check': the system only (is the sandbox there); 'ipc': + System V shared memory (deleting leftovers).
 */
export function profile({ run = null, mode = 'agent', store = STORE, proxyPort = null }) {
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    // Names, sizes and dates (stat), never contents or folder listings: node resolves paths through every parent.
    '(allow file-read-metadata)',
    // User and group lookups, notify(3), the system log, and file watching (FSEvents answers only for readable folders).
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"' +
      ' "com.apple.system.opendirectoryd.membership" "com.apple.system.notification_center" "com.apple.logd"' +
      ' "com.apple.FSEvents"))',
    '(allow file-ioctl (literal "/dev/dtracehelper"))',
    '(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper"))',
    '(allow file-read*',
    ...SYSTEM_READS.map((s) => `  ${s}`),
  ]
  if (mode === 'check') return [...lines, ')'].join('\n')
  if (mode === 'ipc') return [...lines, ')', '(allow ipc-sysv-shm ipc-sysv-sem)'].join('\n')
  if (!run) throw new Error('a profile needs its run folder')
  const l = layout(run)
  if (mode === 'fetch') {
    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535)
      throw new Error("the fetch profile needs the registry proxy's port")
    lines.push(
      // Its own folder (the checked lockfile alone), origin/main's pnpm and the store: never the copy.
      `  (subpath ${sb(l.fetch)}) (subpath ${sb(l.corepack)}) (subpath ${sb(store)}))`,
      `(allow file-write* (subpath ${sb(store)}) (subpath ${sb(l.fetch)}))`,
      // The registry, through the proxy only (it tunnels to registry.npmjs.org:443 and nowhere else): no DNS, no
      // other address or port.
      `(allow network-outbound (remote ip "localhost:${proxyPort}"))`,
    )
    return lines.join('\n')
  }
  if (mode === 'own') {
    lines.push(
      `  (subpath ${sb(run)}))`,
      `(allow file-write* (subpath ${sb(l.wt)}) (subpath ${sb(l.home)}) (subpath ${sb(l.fetch)}))`,
    )
    return lines.join('\n')
  }
  if (mode !== 'agent' && mode !== 'install') throw new Error(`no sandbox mode ${mode}`)
  const install = mode === 'install'
  lines.push(
    `  (subpath ${sb(run)})`,
    ...(install ? [`  (subpath ${sb(store)})`] : []),
    ')',
    `(allow file-write* (subpath ${sb(l.home)})`,
    `  (regex #"^${rx(l.wt)}/(.*/)?${BUILD_DIRS}(/|$)")`,
    `  (regex #"^${rx(l.wt)}/.*\\.tsbuildinfo$")`,
    ...(install ? [`  (subpath ${sb(`${store}/v10/projects`)})`] : []),
    ')',
    // The copy's git data stays as the clone left it (a build-output name inside .git doesn't open it).
    `(deny file-write* (subpath ${sb(`${l.wt}/.git`)}))`,
    // Postgres in the tests: its System V segment and semaphores (removeIpc finds them after; its dynamic shared
    // memory is a file in its data folder: dynamic_shared_memory_type=mmap, as POSIX memory can't be listed).
    '(allow ipc-sysv-shm ipc-sysv-sem)',
    // localhost only (the tests' Postgres and servers). Seatbelt ignores a port deny after a wildcard allow, so local
    // services are reachable: see the runbook.
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
  )
  return lines.join('\n')
}

/**
 * git without settings from outside the copy: no system or global config (the home is writable: a planted
 * .gitconfig or attributes file could change what `git diff` shows), no global attributes or ignore files.
 */
const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'core.attributesFile',
  GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_CONFIG_KEY_1: 'core.excludesFile',
  GIT_CONFIG_VALUE_1: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
}

/** The environment commands get in the sandbox (and nothing else: env -i). */
export function environment({ run }) {
  const l = layout(run)
  return {
    [MARK]: posix.basename(run),
    HOME: l.home,
    TMPDIR: `${l.tmp}/`,
    // zsh's heredoc temp files (its default, /tmp/zsh, is outside what the sandbox writes).
    TMPPREFIX: `${l.tmp}/zsh`,
    USER: REVIEW_USER,
    LOGNAME: REVIEW_USER,
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    // git is the Command Line Tools' own (the /usr/bin/git shim writes an xcrun cache outside the sandbox).
    PATH: `${l.bin}:/Library/Developer/CommandLineTools/usr/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    // Native builds (re2, isolated-vm) offline: node's own headers, the Command Line Tools' Python and SDK (no xcrun
    // shims: they write a cache outside the sandbox).
    npm_config_nodedir: '/usr/local',
    npm_config_python: '/Library/Developer/CommandLineTools/usr/bin/python3',
    SDKROOT: '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk',
    COREPACK_HOME: l.corepack,
    COREPACK_ENABLE_NETWORK: '0',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    ...GIT_ENV,
    // A copy's turbo cache is its own.
    TURBO_CACHE_DIR: `${l.wt}/.turbo/cache`,
    TURBO_TELEMETRY_DISABLED: '1',
    DO_NOT_TRACK: '1',
  }
}

/** zsh single quotes around `text`. */
export const quote = (text) => `'${text.replace(/'/g, `'\\''`)}'`

/**
 * Where a command starts: the same place as `cwd` in a checkout of this repo (the session's cwd stays the main
 * checkout: a `cd` inside the sandbox doesn't outlive its command), `cwd` itself when it's in the run folder, else
 * the copy's root. The wrapper falls back to the copy's root when that folder isn't in the copy.
 */
export function startDir(cwd, { run, checkouts = [REPO] }) {
  const { wt } = layout(run)
  if (typeof cwd !== 'string' || !cwd.startsWith('/')) return wt
  // macOS's /tmp, /var and /etc are links into /private: both spellings name the same place. The run is written the
  // same way before comparing (on Linux, where the tests also run, it really is under /tmp).
  const norm = (p) => posix.normalize(p).replace(/^\/(tmp|var|etc)(?=\/|$)/, '/private/$1')
  const path = norm(cwd)
  const inside = (p, base) => p === base || p.startsWith(`${base}/`)
  const runNorm = norm(run)
  if (inside(path, runNorm)) return run + path.slice(runNorm.length)
  // The longest match first: a worktree inside the main checkout is its own checkout.
  for (const c of [...checkouts].sort((a, b) => b.length - a.length))
    if (inside(path, c)) return wt + path.slice(c.length)
  return wt
}

/** The words that run `args` as the review user (sudo's one rule; never a password prompt). */
const asReviewUser = (args) => [SUDO, '-n', '-u', REVIEW_USER, ...args]

/** The words that run zsh `script` in Seatbelt profile `prof`, as the review user, with only `env`. */
function sandboxWords(prof, env, script) {
  const vars = Object.entries(env).map(([k, v]) => `${k}=${v}`)
  return asReviewUser([SANDBOX_EXEC, '-p', prof, '/usr/bin/env', '-i', ...vars, '/bin/zsh', '-fc', script])
}

/** The command as it runs: as the review user, in the sandbox, with a clean environment, by zsh without startup files. */
export function wrap(command, { cwd, run, checkouts = [REPO] }) {
  const dir = startDir(cwd, { run, checkouts })
  const { wt } = layout(run)
  const script = `{ cd ${quote(dir)} 2>/dev/null || cd ${quote(wt)} } || exit 1\n${command}`
  return sandboxWords(profile({ run }), environment({ run }), script)
    .map((w, i) => (i === 0 ? w : quote(w)))
    .join(' ')
}

/** The rewritten Bash command for an allowed one, or a reason it can't run (no sandbox, no prepared copy). */
export function sandboxed(command, cwd, { root = REVIEW_ROOT, checkouts = [REPO] } = {}) {
  if (!existsSync(SANDBOX_EXEC))
    return { reason: `the OS sandbox (${SANDBOX_EXEC}) is missing, so Bash is blocked` }
  const state = readState(root)
  if (state.problem)
    return {
      reason: `${state.problem}: the main session runs \`node .claude/tools/review-sandbox.mjs prepare\``,
    }
  try {
    return { command: wrap(command, { cwd, run: state.run, checkouts }) }
  } catch (error) {
    return { reason: `the sandbox can't be set up (${error.message})` }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The main session's commands.

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts })
  if (r.status !== 0) {
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n').slice(-15).join('\n')
    throw new Error(`${cmd} ${args.join(' ')} failed (${r.status ?? r.signal}):\n${out}`)
  }
  return r.stdout.trim()
}

const git = (args, cwd = REPO) => run('git', args, { cwd })

/** Runs zsh `script` as the review user in the sandbox `prof`, with only `env`; throws with the output's end. */
export function inSandbox(prof, env, script, what) {
  const [cmd, ...args] = sandboxWords(prof, env, script)
  // From /, which the review user can open (sudo keeps the caller's folder).
  const r = spawnSync(cmd, args, { encoding: 'utf8', cwd: '/' })
  if (r.status !== 0) {
    const out = `${r.stdout}${r.stderr}`.trim().split('\n').slice(-12).join('\n')
    throw new Error(`${what} failed:\n${out}`)
  }
  return r.stdout
}

/** Why the review user can't be used (missing, or sudo's rule), or null. */
export function reviewUserProblem() {
  if (spawnSync('/usr/bin/id', ['-u', REVIEW_USER]).status !== 0)
    return `the review user ${REVIEW_USER} doesn't exist: run \`${SETUP}\` once`
  const [cmd, ...args] = asReviewUser([SANDBOX_EXEC, '-p', profile({ mode: 'check' }), '/usr/bin/true'])
  const r = spawnSync(cmd, args, { encoding: 'utf8', cwd: '/' })
  if (r.status !== 0)
    return `sudo can't start the sandbox as ${REVIEW_USER} (${(r.stderr ?? '').trim()}): run \`${SETUP}\` once`
  return null
}

/** Grants the review user `perms` on `dir` (an ACL entry; the folder's mode stays private). */
function grant(dir, perms) {
  run('/bin/chmod', ['+a', `user:${REVIEW_USER} allow ${perms}`, dir])
}

/**
 * A new run folder in `root` (made private if missing): ours, mode 700; the review user may only pass through the
 * root, and list and add folders in the run (its own wt, home, fetch). Returns its path.
 */
export function makeRun(root) {
  if (!existsSync(root)) {
    mkdirSync(root, { mode: 0o700 })
    chmodSync(root, 0o700)
  }
  const run = `${root}/run-${randomBytes(8).toString('hex')}`
  mkdirSync(run, { mode: 0o700 })
  for (const dir of [root, run]) if (folderProblem(dir)) throw new Error(folderProblem(dir))
  grant(root, 'search')
  return run
}

/** Lets the review user into a run made by makeRun, once the main session's own files are in it. */
export const openRun = (run) => grant(run, 'list,search,add_subdirectory')

/** The review user's processes (pids); throws when ps fails (an empty list must mean none). */
function reviewPids() {
  const ps = spawnSync('/bin/ps', ['-U', REVIEW_USER, '-o', 'pid='], { encoding: 'utf8' })
  // ps exits 1 when it lists nothing; anything else, or no output to read, is a failure.
  if (ps.error || ps.status > 1 || typeof ps.stdout !== 'string')
    throw new Error(`can't list ${REVIEW_USER}'s processes (ps: ${ps.error?.message ?? ps.status})`)
  return ps.stdout.split('\n').map(Number).filter(Boolean)
}

/** Sends `signal` as the review user: to `pids`, or to every process of its own (kill -1; that kill gets it too). */
function signal(sig, pids = null) {
  if (pids && !pids.length) return
  const [cmd, ...args] = asReviewUser(['/bin/kill', `-${sig}`, ...(pids ? pids.map(String) : ['-1'])])
  spawnSync(cmd, args, { cwd: '/' })
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * Stops every process of the review user (leftovers of earlier runs), even ones that keep forking new ones: each one
 * seen is frozen (a stopped process can't fork) until a listing shows no new one, then all are killed (kill -1:
 * whatever their environment or folder), until none is left. The kill is sent even when none is seen (one may be
 * starting). Returns their pids; throws if some won't stop. (Freezing goes by pid: `kill -STOP -1` would freeze the
 * kill itself, and sudo with it.)
 */
export function killLeftovers() {
  if (spawnSync('/usr/bin/id', ['-u', REVIEW_USER]).status !== 0) return []
  const seen = new Set()
  for (let round = 0; round < 20; round++) {
    let before = null
    for (let i = 0; i < 100; i++) {
      const now = reviewPids().sort((a, b) => a - b)
      for (const p of now) seen.add(p)
      const key = now.join(',')
      if (key === before) break
      signal('STOP', now)
      before = key
    }
    signal('KILL')
    pause(100)
    if (!reviewPids().length) return [...seen]
  }
  throw new Error(
    `${REVIEW_USER}'s processes won't stop (${reviewPids().join(', ')}): ${reviewUserProblem() ?? 'stop them by hand'}`,
  )
}

/**
 * Deletes the review user's System V shared memory and semaphores: they outlive their processes, and the system has
 * few of them (32 shared memory segments), so leftovers could keep the user's own Postgres from starting.
 */
export function removeIpc() {
  const ipcs = spawnSync('/usr/bin/ipcs', ['-c', '-m', '-s'], { encoding: 'utf8' })
  if (ipcs.status !== 0)
    throw new Error(`can't list shared memory (ipcs: ${ipcs.error?.message ?? ipcs.status})`)
  const args = []
  for (const line of ipcs.stdout.split('\n')) {
    // T ID KEY MODE OWNER GROUP CREATOR CGROUP: by owner or creator (the owner can be given away; the creator can't,
    // and the creator may still delete it).
    const m = /^([ms])\s+(\d+)\s+\S+\s+\S+\s+(\S+)\s+\S+\s+(\S+)\s/.exec(line)
    if (m && (m[3] === REVIEW_USER || m[4] === REVIEW_USER)) args.push(`-${m[1]}`, m[2])
  }
  if (args.length)
    inSandbox(profile({ mode: 'ipc' }), {}, `/usr/bin/ipcrm ${args.join(' ')}`, 'deleting shared memory')
  return args.length / 2
}

/**
 * Deletes a run folder: what is in the review user's folders as that user (in the sandbox; the folders themselves sit
 * in ours, which it may not delete from), then the rest.
 */
export function removeRun(run) {
  const l = layout(run)
  // Only what the review user owns (a folder of ours goes with the rest below).
  const theirs = [l.wt, l.home, l.fetch].filter((p) => {
    try {
      return lstatSync(p).uid !== userInfo().uid
    } catch {
      return false
    }
  })
  const hint = () =>
    reviewUserProblem() ?? `sudo .claude/tools/review-user-setup.sh --remove, or remove ${run} by hand`
  if (theirs.length) {
    const f = theirs.map(quote).join(' ')
    try {
      inSandbox(
        profile({ run, mode: 'own' }),
        { PATH: '/usr/bin:/bin' },
        // Flags, modes and ACLs it may have set to keep its files are undone first. The quick way, over the whole
        // tree; when that can't delete everything (a locked file in a closed folder, a closed folder in one an ACL
        // closes), item by item, top down: find unlocks each folder before it reads it (a link's own flags only;
        // chmod -h can't open an item an ACL closes). Then the folders themselves are opened, so we can delete them.
        [
          `/usr/bin/chflags nouchg,nouappnd ${f}; /bin/chmod -N ${f}; /bin/chmod u+rwx ${f};`,
          `/usr/bin/chflags -R nouchg,nouappnd ${f} 2>/dev/null;`,
          `/bin/chmod -R u+rwX ${f} 2>/dev/null;`,
          `/bin/chmod -R -N ${f} 2>/dev/null;`,
          `/usr/bin/find ${f} -mindepth 1 -delete 2>/dev/null ||`,
          `{ /usr/bin/find ${f} '(' -exec /usr/bin/chflags -h nouchg,nouappnd {} ';' -o -true ')' ! -type l`,
          `'(' -exec /bin/chmod -N {} ';' -o -true ')' -exec /bin/chmod u+rwX {} ';' 2>/dev/null;`,
          `/usr/bin/find ${f} -mindepth 1 -delete; };`,
          `/usr/bin/chflags nouchg,nouappnd ${f} && /bin/chmod -N ${f} && /bin/chmod 755 ${f}`,
          `&& out=$(/usr/bin/find ${f} -mindepth 1 -print -quit) && [[ -z $out ]]`,
        ].join(' '),
        `deleting ${run}'s files as ${REVIEW_USER}`,
      )
    } catch (error) {
      throw new Error(`${error.message}\n(${hint()})`)
    }
  }
  try {
    for (const p of theirs) rmdirSync(p)
    rmSync(run, { recursive: true, force: true })
  } catch (error) {
    throw new Error(`removing ${run}: ${error.message}\n(${hint()})`)
  }
}

/** Where `remove` keeps the commit whose copy it removed (verify reads it after the copy is gone): in the private
 * review folder, which `remove` then keeps. */
export const reviewedFile = (root) => `${root}/reviewed.json`

/** The last removed copy's { sha, ref } when the file is ours, plain and private; else null. */
function readReviewed(root) {
  const file = reviewedFile(root)
  try {
    const st = lstatSync(file)
    if (!st.isFile() || st.uid !== userInfo().uid || (st.mode & 0o077) !== 0) return null
    const r = JSON.parse(readFileSync(file, 'utf8'))
    return typeof r?.sha === 'string' ? r : null
  } catch {
    return null
  }
}

/**
 * Deletes the review folder: its state first (the guard then blocks Bash), then every process of the review user, its
 * shared memory, and the runs. `record`: keep the copy's commit for verify in the (then otherwise empty) folder; the
 * command line's remove does.
 */
export function remove(root = REVIEW_ROOT, { kill = true, record = false } = {}) {
  let killed = []
  if (existsSync(root)) {
    const st = lstatSync(root)
    if (st.isSymbolicLink() || st.uid !== userInfo().uid)
      throw new Error(`${root} isn't ours: remove it by hand`)
    const state = readState(root)
    rmSync(`${root}/state.json`, { force: true })
    if (record && !state.problem) {
      rmSync(reviewedFile(root), { force: true })
      writeFileSync(
        reviewedFile(root),
        `${JSON.stringify({ sha: state.sha, ref: state.ref, removedAt: new Date().toISOString() })}\n`,
        { mode: 0o600, flag: 'wx' },
      )
    }
  }
  if (kill) {
    killed = killLeftovers()
    removeIpc()
  }
  if (existsSync(root)) {
    for (const name of readdirSync(root)) if (/^run-/.test(name)) removeRun(`${root}/${name}`)
    if (!record) rmSync(root, { recursive: true, force: true })
  }
  return killed
}

/** The pnpm version in a package.json's packageManager: a plain version, or refused. */
function pnpmVersion(packageJson, where) {
  const pm = JSON.parse(packageJson).packageManager ?? ''
  const m = /^pnpm@(\d+\.\d+\.\d+)(\+sha(?:256|512)\.[0-9a-f]+)?$/.exec(pm)
  if (!m) throw new Error(`${where}'s packageManager ${JSON.stringify(pm)} isn't a plain pnpm version`)
  return m[1]
}

/** Copies pnpm `version` from the user's corepack cache (downloaded there if missing) into `corepack`; its pnpm.cjs. */
function stagePnpm(version, corepack) {
  const corepackHome = `${HOME}/.cache/node/corepack`
  const dir = `${corepackHome}/v1/pnpm/${version}`
  if (!existsSync(`${dir}/bin/pnpm.cjs`)) {
    // A download into the cache only (--cache-only: the user's default pnpm stays as it is), run by nobody here.
    run('corepack', ['install', '-g', '--cache-only', `pnpm@${version}`], {
      cwd: '/',
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME,
        COREPACK_HOME: corepackHome,
        COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
      },
    })
  }
  const target = `${corepack}/v1/pnpm/${version}`
  if (!existsSync(target)) {
    mkdirSync(posix.dirname(target), { recursive: true })
    run('/bin/cp', ['-c', '-R', dir, target]) // an APFS clone: no extra space
  }
  return `${target}/bin/pnpm.cjs`
}

/** The review files that differ between this checkout and origin/main (the agents run under this checkout's). */
function reviewFilesChanged() {
  const files = [
    '.claude/hooks/review-agent-guard.mjs',
    '.claude/tools/review-sandbox.mjs',
    '.claude/tools/registry-proxy.mjs',
    '.claude/agents',
  ]
  const r = spawnSync('git', ['diff', '--name-only', 'origin/main', '--', ...files], {
    cwd: REPO,
    encoding: 'utf8',
  })
  return r.status === 0 ? r.stdout.trim().split('\n').filter(Boolean) : files
}

/**
 * YAML that can hide what a line seems to say: escapes, anchors and aliases, tags, merges, explicit keys (`? key`
 * anywhere, its `:` on a later line), a line that starts with `:`, several documents, directives.
 */
const NOT_PLAIN = /\\|(^|[\s:,[{-])[&*!][^\s]|<<|(^|[\s,[{])\?(\s|$)|^\s*:|^---|^\.\.\.|^%/m

/** A registry package's resolution, as pnpm writes it. */
const REGISTRY_RESOLUTION = /^ {4}resolution: \{integrity: sha(512|1)-[A-Za-z0-9+/]+=*\}$/

/** The fields pnpm writes for a registry package (a tarball or git one also has version, name or others). */
const PACKAGE_FIELDS = new Set([
  'resolution',
  'engines',
  'cpu',
  'os',
  'libc',
  'hasBin',
  'deprecated',
  'peerDependencies',
  'peerDependenciesMeta',
  'bundledDependencies',
])

/** Line breaks YAML may see inside what JavaScript reads as one line. */
const OTHER_BREAKS = /[\r\u0085\u2028\u2029]/

/**
 * A resolution or tarball key anywhere but the strict registry line (checked on every line, deprecation notes too: a
 * backstop to the layout check). Every source pnpm reads sits in a resolution; a package named so would be refused.
 */
const OTHER_SOURCE = /\b(tarball|resolution)['"]?\s*:/i

/**
 * Why the commit's lockfile could make `pnpm fetch` (which has the network) fetch from anywhere but the registry, or
 * null. The fetch reads this lockfile alone, in a folder of its own (never the branch's settings, .npmrc or other
 * lockfiles), so the lockfile is all there is to check. It accepts only the plain form pnpm writes, so a YAML
 * spelling can't hide a source: version 9.0, no comments, escapes, anchors, tags, explicit keys, other line breaks or
 * extra documents; bare top-level keys, each once; in packages every entry `  name@version:` with only the fields pnpm
 * writes for a registry package, bare, at four spaces, and exactly one resolution, a registry integrity. Any other
 * line with a source's key (tarball, repo, a resolution elsewhere) is refused too.
 */
export function fetchProblem({ lockfile }) {
  if (typeof lockfile !== 'string' || !lockfile) return 'the commit has no pnpm-lock.yaml'
  if (OTHER_BREAKS.test(lockfile)) return 'pnpm-lock.yaml has line breaks other than \\n'
  const bad = (why, line) => `pnpm-lock.yaml ${why}: ${line.trim().slice(0, 80)}`
  let first = true
  let section = null
  const sections = new Set()
  let entry = null // the package entry being read, and whether it had its resolution
  let field = null // its field being read
  const close = () =>
    entry && !entry.resolved ? `has a package without a registry resolution (${entry.name})` : null
  for (const line of lockfile.split('\n')) {
    if (!line.trim()) continue
    // pnpm writes no comments, and one could hold what a quoted value left open on the line before goes on with.
    if (/^\s*#/.test(line)) return bad('has a comment', line)
    // Indented with spaces only (YAML doesn't count a tab, NBSP or BOM as indentation; trimStart would).
    const indent = /^ */.exec(line)[0].length
    if (/\s/.test(line[indent])) return bad('is indented with something other than spaces', line)
    const inDeprecated =
      section === 'packages' && (field === 'deprecated' ? indent > 4 : /^ {4}deprecated: /.test(line))
    if (!inDeprecated && NOT_PLAIN.test(line))
      return bad('has escapes, anchors, tags, explicit keys or several documents', line)
    if (OTHER_SOURCE.test(line) && !REGISTRY_RESOLUTION.test(line))
      return bad('names a source other than the registry', line)
    if (first) {
      if (line !== "lockfileVersion: '9.0'") return bad("isn't a version 9.0 lockfile", line)
      first = false
    }
    if (indent === 0) {
      const why = section === 'packages' && close()
      if (why) return bad(why, line)
      // A top-level key is bare (no quotes, no space before its colon) and its value, if any, a plain scalar.
      if (!/^[A-Za-z]+:( [^{[\s].*)?$/.test(line) || /[{[]/.test(line))
        return bad("has a top-level line that isn't a plain key", line)
      section = line.slice(0, line.indexOf(':'))
      if (sections.has(section)) return bad('has a top-level key twice', line)
      sections.add(section)
      if (section === 'packages' && line !== 'packages:')
        return bad("has a packages: that isn't a plain list", line)
      entry = null
      field = null
      continue
    }
    if (section !== 'packages') continue
    if (indent === 2) {
      const why = close()
      if (why) return bad(why, line)
      if (!/^ {2}\S.*:$/.test(line) || /[{[]/.test(line))
        return bad("has a package entry that isn't plain", line)
      entry = { name: line.trim().slice(0, -1), resolved: false }
      field = null
    } else if (indent === 4 && entry) {
      const key = /^ {4}([A-Za-z]+):( |$)/.exec(line)?.[1]
      if (!key || !PACKAGE_FIELDS.has(key))
        return bad("has a field pnpm doesn't write for a registry package", line)
      if (key === 'resolution') {
        if (!REGISTRY_RESOLUTION.test(line) || entry.resolved)
          return bad("has a dependency that isn't a registry package", line)
        entry.resolved = true
      }
      field = key
    } else if (indent > 4 && field && field !== 'resolution') {
      // the value of the field above, on lines of its own
    } else return bad('has a package laid out unlike pnpm writes it', line)
  }
  if (first) return 'pnpm-lock.yaml is empty'
  const why = section === 'packages' && close()
  return why ? `pnpm-lock.yaml ${why}` : null
}

/** registry-proxy.mjs, started as the user for one fetch: resolves to { port, stop }. */
function startRegistryProxy() {
  const child = spawn(NODE, [`${REPO}/.claude/tools/registry-proxy.mjs`], {
    cwd: '/',
    env: { PATH: '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const exited = new Promise((done) => child.once('exit', done))
  child.once('error', () => {})
  // Stops it and resolves once it has exited (the install, which runs the branch's scripts, starts only then).
  const stop = () => {
    child.stdin.end()
    child.kill()
    return exited
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop()
      reject(new Error("the registry proxy didn't start"))
    }, 10_000)
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
      const m = /^(\d+)\n/.exec(out)
      if (!m) return
      clearTimeout(timer)
      resolve({ port: Number(m[1]), stop })
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`the registry proxy exited (${code})`))
    })
  })
}

async function prepare(ref, { fetch = false, root = REVIEW_ROOT } = {}) {
  if (!existsSync(SANDBOX_EXEC)) throw new Error(`${SANDBOX_EXEC} is missing (macOS only)`)
  // The shim and the fetch run this node as the review user, in the sandbox: it must be a system install.
  if (!/^\/usr\/(local\/)?bin\/node$/.test(NODE))
    throw new Error(
      `run prepare with the system node (/usr/local/bin/node), not ${NODE}: the sandbox can't read it`,
    )
  const sha = git(['rev-parse', '--verify', `${ref}^{commit}`])
  const originMain = git(['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'])
  // From git, not the copy's files (a link there could point anywhere).
  // The whole file or an error (git show's output cut at Node's 1 MiB default would hide the rest); null: no file.
  const show = (path) => {
    const r = spawnSync('git', ['show', `${sha}:${path}`], {
      cwd: REPO,
      encoding: 'utf8',
      maxBuffer: 256 * 2 ** 20,
    })
    if (r.error) throw new Error(`git show ${path}: ${r.error.message}`)
    if (r.status !== 0) {
      if (spawnSync('git', ['cat-file', '-e', `${sha}:${path}`], { cwd: REPO }).status !== 0) return null
      throw new Error(`git show ${path} failed (${r.status})`)
    }
    return r.stdout
  }
  const branchPnpm = pnpmVersion(git(['show', `${sha}:package.json`]), ref)
  const mainPnpm = pnpmVersion(git(['show', `${originMain}:package.json`]), 'origin/main')
  // The lockfile a fetch reads: checked here, and handed over as checked (not read again from the copy).
  const lockfile = fetch ? show('pnpm-lock.yaml') : null
  if (fetch) {
    const problem = fetchProblem({ lockfile })
    if (problem) throw new Error(`--fetch refused: ${problem}`)
  }
  const userProblem = reviewUserProblem()
  if (userProblem) throw new Error(userProblem)
  remove(root)
  // A new copy is under review: the last removed one no longer counts for verify.
  rmSync(reviewedFile(root), { force: true })
  const runDir = makeRun(root)
  const l = layout(runDir)

  // The main session's part: pnpm (from its corepack cache), the shim, and a bundle of the commit and origin/main.
  const pnpmCjs = stagePnpm(branchPnpm, l.corepack)
  const mainCjs = fetch ? stagePnpm(mainPnpm, l.corepack) : null
  mkdirSync(l.bin, { mode: 0o755 })
  writeFileSync(`${l.bin}/pnpm`, `#!/bin/sh\nexec ${quote(NODE)} ${quote(pnpmCjs)} "$@"\n`, { mode: 0o755 })
  const tmpRef = 'refs/ow-review/head'
  git(['update-ref', tmpRef, sha])
  try {
    git(['bundle', 'create', '--quiet', l.bundle, 'refs/remotes/origin/main', tmpRef])
  } finally {
    git(['update-ref', '-d', tmpRef])
  }
  chmodSync(l.bundle, 0o644)
  if (fetch) writeFileSync(l.lock, lockfile, { mode: 0o644 })
  openRun(runDir)

  // The review user's part, each step in its own sandbox: the clone (from the bundle only), the fetch, the install.
  const env = environment({ run: runDir })
  const own = (script, what) => inSandbox(profile({ run: runDir, mode: 'own' }), env, script, what)
  own(
    [
      `mkdir -p ${quote(l.tmp)}${fetch ? ` ${quote(l.fetch)}` : ''}`,
      `git -c init.defaultBranch=main init -q ${quote(l.wt)}`,
      `cd ${quote(l.wt)}`,
      `git fetch -q ${quote(l.bundle)} '+refs/remotes/origin/main:refs/remotes/origin/main' '+${tmpRef}:${tmpRef}'`,
      `git checkout -q --detach ${sha}`,
      `git update-ref -d ${tmpRef}`,
      `[ "$(git rev-parse refs/remotes/origin/main)" = ${originMain} ]`,
      // The fetch's folder: the checked lockfile and a bare package.json, nothing of the branch's else.
      ...(fetch
        ? [
            `mkdir ${quote(l.project)}`,
            `cp ${quote(l.lock)} ${quote(`${l.project}/pnpm-lock.yaml`)}`,
            `printf '%s\\n' '{"name":"ow-review-fetch","private":true}' > ${quote(`${l.project}/package.json`)}`,
          ]
        : []),
    ].join(' && '),
    'the clone (in the sandbox)',
  )
  const pnpmFlags =
    `--config.package-import-method=clone --config.store-dir=${quote(STORE)} ` +
    '--config.manage-package-manager-versions=false'
  if (fetch) {
    // Missing packages from the registry, into the store: origin/main's pnpm (not the branch's) in a sandbox of its
    // own (reads its folder, pnpm and the store; writes the store and its folder), with the checked lockfile alone,
    // no pnpmfile, no scripts and no branch lockfiles merged in. Its only way out is the registry proxy (registry.
    // npmjs.org:443 and nothing else), so no lockfile spelling can make it download from anywhere else. It never sees
    // the copy, so the install below runs every build from an empty node_modules.
    // Nothing of the review user's may be running while the proxy is up: it would be a way out to the registry.
    killLeftovers()
    if (reviewPids().length)
      throw new Error(`${REVIEW_USER} processes are still running: the fetch can't start`)
    const proxy = await startRegistryProxy()
    try {
      const url = `http://127.0.0.1:${proxy.port}`
      inSandbox(
        profile({ run: runDir, mode: 'fetch', proxyPort: proxy.port }),
        {
          HOME: l.fetch,
          TMPDIR: `${l.fetch}/`,
          PATH: '/usr/local/bin:/usr/bin:/bin',
          HTTPS_PROXY: url,
          https_proxy: url,
          HTTP_PROXY: url,
          http_proxy: url,
        },
        `cd ${quote(l.project)} && ${quote(NODE)} ${quote(mainCjs)} fetch --ignore-pnpmfile --ignore-scripts ` +
          '--config.registry=https://registry.npmjs.org/ --config.merge-git-branch-lockfiles=false ' +
          `--config.git-branch-lockfile=false --config.https-proxy=${url} --config.proxy=${url} ` +
          `--config.noproxy= ${pnpmFlags}`,
        'the fetch (in its sandbox)',
      )
    } finally {
      await proxy.stop()
    }
  }
  // The install, in the sandbox: offline, the store readable, its projects/ list writable. Then no build may be
  // pending (embedded Postgres, re2, isolated-vm, esbuild): a copy without them fails its tests for nothing.
  const pendingCheck =
    'const m = JSON.parse(require("fs").readFileSync("node_modules/.modules.yaml", "utf8"));' +
    'const p = m.pendingBuilds ?? [];' +
    'if (p.length) { console.error("builds not run: " + p.join(", ")); process.exit(1) }'
  inSandbox(
    profile({ run: runDir, mode: 'install' }),
    env,
    `cd ${quote(l.wt)} && pnpm install --offline --frozen-lockfile ${pnpmFlags} && ${quote(NODE)} -e ${quote(pendingCheck)}`,
    'the install in the sandbox (missing packages? prepare again with --fetch)',
  )
  // Install scripts are the branch's code: nothing they started lives on into the review.
  killLeftovers()
  removeIpc()
  // Only now is the copy usable: the guard refuses Bash until the state says the install finished.
  writeFileSync(
    `${root}/state.json`,
    `${JSON.stringify({ sha, ref, run: runDir, installed: true, preparedAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  )
  return { sha, wt: l.wt, changed: reviewFilesChanged() }
}

/**
 * Problems that stop a PR: REF isn't the reviewed commit (the prepared copy's, or the last one `remove` took away),
 * or the checkout has changes the agents never saw.
 */
function verify(ref, root = REVIEW_ROOT) {
  const state = readState(root)
  const reviewed = state.problem ? readReviewed(root) : state
  if (!reviewed) return [`no reviewed commit: ${state.problem}`]
  const problems = []
  const sha = git(['rev-parse', '--verify', `${ref}^{commit}`])
  if (sha !== reviewed.sha)
    problems.push(`${ref} is ${sha.slice(0, 12)}, the reviewed copy was of ${reviewed.sha.slice(0, 12)}`)
  const dirty = git(['status', '--porcelain', '--untracked-files=normal'])
  if (dirty) problems.push(`the checkout has uncommitted changes:\n${dirty}`)
  return problems.length ? problems : { sha: reviewed.sha }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const [cmd, ...args] = process.argv.slice(2)
  const ref = args.find((a) => !a.startsWith('--')) ?? 'HEAD'
  try {
    if (cmd === 'prepare') {
      const { sha, wt, changed } = await prepare(ref, { fetch: args.includes('--fetch') })
      console.log(`Review copy of ${ref} (${sha.slice(0, 12)}) ready in ${wt}.`)
      if (changed.length)
        console.log(
          `Note: the agents run under THIS checkout's guard, sandbox and agent files, which differ from origin/main ` +
            `(${changed.join(', ')}). Unless the branch under review is the one changing them, switch this checkout ` +
            'to main before starting the agents.',
        )
    } else if (cmd === 'verify') {
      const result = verify(ref)
      if (Array.isArray(result)) {
        console.error(`Not the reviewed state:\n- ${result.join('\n- ')}`)
        process.exit(1)
      }
      console.log(`${ref} is the reviewed commit (${result.sha.slice(0, 12)}), and the checkout is clean.`)
    } else if (cmd === 'remove') {
      const killed = remove(REVIEW_ROOT, { record: true })
      console.log(
        `Review copy removed${killed.length ? `; stopped ${REVIEW_USER}'s processes ${killed.join(', ')}` : ''}.`,
      )
    } else {
      console.error('usage: review-sandbox.mjs prepare [REF] [--fetch] | verify [REF] | remove')
      process.exit(2)
    }
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
