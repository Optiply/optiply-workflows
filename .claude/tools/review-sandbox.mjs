#!/usr/bin/env node
// The review agents' OS sandbox (macOS Seatbelt), deny-by-default. See docs/runbooks/cloud-security.md, "Weak spots".
//
// The review guard (.claude/hooks/review-agent-guard.mjs) decides from a command's text whether it reads or writes;
// it is a guard against mistakes, not a wall. This is the wall: every Bash command the guard lets through runs here,
// in a sandbox that denies everything not listed below:
//
// - reads: this run's review copy (a git worktree of the commit under review), the main checkout's .git (the copy's
//   objects and refs; not the checkout's files), the system and the toolchains (node, corepack's pnpm, git);
// - writes: only this run's home/ and the copy's build output and caches (node_modules, dist, .turbo, coverage,
//   *.tsbuildinfo): the copy's sources stay as the commit has them;
// - network: none, except localhost (the tests start Postgres and HTTP servers on 127.0.0.1; Seatbelt can't allow only
//   the ports they open, so local services are reachable: see the runbook). No DNS, no Unix sockets (Docker, ssh-agent,
//   Claude Code's messaging), no Apple Events, clipboard, keychain, LaunchServices or launchd;
// - a clean environment (env -i): the session's variables (tokens included) don't reach the commands. (Seatbelt can't
//   stop a process reading the arguments and environments of the user's other processes: see the runbook.)
//
// Each `prepare` makes a new run folder with a random name: a process left running by an earlier run (nothing stops a
// sandboxed command from leaving one) has rights only on its own, older folder. Leftovers are also killed at each
// prepare and remove (best effort: by the OW_REVIEW_RUN mark in their environment, or a cwd in the review folder).
//
// The copy has its own node_modules, cloned (APFS copy-on-write), not hard-linked: a write there can't reach the pnpm
// store the user's checkouts share. Its dependencies are installed inside the sandbox too (the store is read, only its
// projects/ list is written), so the branch's .pnpmfile.cjs and install scripts run boxed in. `--fetch` downloads
// missing packages with origin/main's pnpm in a sandbox of its own (HTTPS out, writes only to the store).
//
// The main session (not the agents) runs, before starting the agents and before opening the PR:
//   node .claude/tools/review-sandbox.mjs prepare [REF] [--fetch]   a copy of REF (default HEAD) for the agents
//   node .claude/tools/review-sandbox.mjs verify [REF]              REF is the prepared commit; the checkout is clean
//   node .claude/tools/review-sandbox.mjs remove                    stop leftovers, delete the copy
// It never runs git inside the copy and never runs the copy's code outside the sandbox.
//
// Test: node --test .claude/hooks/review-sandbox.test.mjs

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

/** The review folder: outside the home folder, the user's own and private (checked), cleared at each reboot. */
export const REVIEW_ROOT = `/private/tmp/ow-review-${userInfo().uid}`

/** The environment variable that marks the sandbox's processes (to find leftovers). */
export const MARK = 'OW_REVIEW_RUN'

const HOME = homedir()
/** The checkout this file belongs to (the main session's). */
const REPO = posix.resolve(posix.dirname(fileURLToPath(import.meta.url)), '../..')

/** A run's parts. */
export function layout(run) {
  return { run, wt: `${run}/wt`, home: `${run}/home`, tmp: `${run}/home/tmp`, bin: `${run}/bin` }
}

/** Why `dir` can't be trusted (missing, not a plain folder, not ours, open to others), or null. */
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
 * The prepared copy ({ sha, ref, git, run, installed, preparedAt }) when the review folder, its state and its run
 * folder can be trusted and the install finished; else { problem }.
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
  if (typeof state?.sha !== 'string' || typeof state.git !== 'string' || typeof state.run !== 'string')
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
 * The Seatbelt profile for a run. `mode`: 'agent' (the agents' commands), 'install' (+ reading the pnpm store and
 * writing its projects/ list), 'fetch' (the store, a temp home, the copy's node_modules, the registry over HTTPS).
 */
export function profile({ run, git, home = HOME, mode = 'agent', store = null, fetchHome = null }) {
  const l = layout(run)
  const corepack = `${home}/.cache/node/corepack`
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
    `  (subpath ${sb(corepack)})`,
  ]
  if (mode === 'fetch') {
    if (!store || !fetchHome) throw new Error('fetch needs the store and a home')
    lines.push(
      `  (subpath ${sb(l.wt)}) (subpath ${sb(store)}) (subpath ${sb(fetchHome)}))`,
      // pnpm fetch fills the copy's node_modules too (cloned from the store, like the install).
      `(allow file-write* (subpath ${sb(store)}) (subpath ${sb(fetchHome)}) (subpath ${sb(`${l.wt}/node_modules`)}))`,
      // The registry: DNS and HTTPS. Nothing on localhost.
      '(allow mach-lookup (global-name "com.apple.SystemConfiguration.DNSConfiguration"))',
      '(allow network-outbound (literal "/private/var/run/mDNSResponder") (remote ip "*:443"))',
    )
    return lines.join('\n')
  }
  lines.push(
    `  (subpath ${sb(git)})`,
    `  (subpath ${sb(run)})`,
    ...(mode === 'install' && store ? [`  (subpath ${sb(store)})`] : []),
    ')',
    `(allow file-write* (subpath ${sb(l.home)})`,
    `  (regex #"^${rx(l.wt)}/(.*/)?${BUILD_DIRS}(/|$)")`,
    `  (regex #"^${rx(l.wt)}/.*\\.tsbuildinfo$")`,
    ...(mode === 'install' && store ? [`  (subpath ${sb(`${store}/v10/projects`)})`] : []),
    ')',
    // Later rules win for files: the shim the main session wrote stays as it wrote it.
    `(deny file-write* (subpath ${sb(l.bin)}))`,
    // Postgres in the tests: its System V segment and its POSIX dynamic shared memory (named /PostgreSQL.<n>).
    '(allow ipc-sysv-shm ipc-sysv-sem)',
    '(allow ipc-posix-shm (ipc-posix-name-regex #"^/PostgreSQL\\."))',
    // localhost only (the tests' Postgres and servers). Seatbelt ignores a port deny after a wildcard allow, so local
    // services are reachable: see the runbook.
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
  )
  return lines.join('\n')
}

/** The environment commands get in the sandbox (and nothing else: env -i). */
export function environment({ run, home = HOME }) {
  const l = layout(run)
  return {
    [MARK]: posix.basename(run),
    HOME: l.home,
    TMPDIR: `${l.tmp}/`,
    USER: userInfo().username,
    LOGNAME: userInfo().username,
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    // git is the Command Line Tools' own (the /usr/bin/git shim writes an xcrun cache outside the sandbox).
    PATH: `${l.bin}:/Library/Developer/CommandLineTools/usr/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    COREPACK_HOME: `${home}/.cache/node/corepack`,
    COREPACK_ENABLE_NETWORK: '0',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    // A worktree shares the main checkout's turbo cache by default: outside the sandbox. The copy keeps its own.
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
  const path = posix.normalize(cwd).replace(/^\/(tmp|var|etc)(?=\/|$)/, '/private/$1')
  const inside = (p, base) => p === base || p.startsWith(`${base}/`)
  if (inside(path, run)) return path
  for (const c of checkouts) if (inside(path, c)) return wt + path.slice(c.length)
  return wt
}

/** The command as it runs: in the sandbox, with a clean environment, by zsh without its startup files. */
export function wrap(command, { cwd, run, git, home = HOME, checkouts = [REPO] }) {
  const env = Object.entries(environment({ run, home })).map(([k, v]) => quote(`${k}=${v}`))
  const dir = startDir(cwd, { run, checkouts })
  const { wt } = layout(run)
  return [
    SANDBOX_EXEC,
    '-p',
    quote(profile({ run, git, home })),
    '/usr/bin/env',
    '-i',
    ...env,
    '/bin/zsh',
    '-fc',
    quote(`{ cd ${quote(dir)} 2>/dev/null || cd ${quote(wt)} } || exit 1\n${command}`),
  ].join(' ')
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
    return { command: wrap(command, { cwd, run: state.run, git: state.git, checkouts }) }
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

/** This process and its parents (never killed). */
function ancestors() {
  const own = new Set([process.pid])
  let pid = process.ppid
  for (let i = 0; i < 64 && pid > 1; i++) {
    own.add(pid)
    const r = spawnSync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' })
    pid = Number(r.stdout.trim())
  }
  return own
}

/**
 * Kills processes left by earlier runs (best effort): those whose environment carries the mark, and those whose cwd
 * is in the review folder. Returns their pids.
 */
export function killLeftovers(root = REVIEW_ROOT) {
  const pids = new Set()
  const ps = spawnSync('/bin/ps', ['-E', '-ww', '-ax', '-o', 'pid=,command='], { encoding: 'utf8' })
  for (const line of (ps.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s(.*)$/.exec(line)
    if (m?.[2].includes(` ${MARK}=run-`)) pids.add(Number(m[1]))
  }
  const lsof = spawnSync('/usr/sbin/lsof', ['-n', '-d', 'cwd', '-F', 'pn'], { encoding: 'utf8' })
  let pid = null
  for (const line of (lsof.stdout ?? '').split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && (line.slice(1) === root || line.startsWith(`n${root}/`))) pids.add(pid)
  }
  const own = ancestors()
  const killed = []
  for (const p of pids) {
    if (!p || own.has(p)) continue
    try {
      process.kill(p, 'SIGKILL')
      killed.push(p)
    } catch {}
  }
  return killed
}

/** Stops leftovers, deletes the review folder (links inside are removed, not followed) and the worktree's entry. */
export function remove(root = REVIEW_ROOT) {
  const killed = killLeftovers(root)
  if (existsSync(root)) {
    const st = lstatSync(root)
    if (st.isSymbolicLink() || st.uid !== userInfo().uid)
      throw new Error(`${root} isn't ours: remove it by hand`)
    rmSync(root, { recursive: true, force: true })
  }
  git(['worktree', 'prune'])
  return killed
}

/** The pnpm version in a package.json's packageManager: a plain version, or refused. */
function pnpmVersion(packageJson, where) {
  const pm = JSON.parse(packageJson).packageManager ?? ''
  const m = /^pnpm@(\d+\.\d+\.\d+)(\+sha(?:256|512)\.[0-9a-f]+)?$/.exec(pm)
  if (!m) throw new Error(`${where}'s packageManager ${JSON.stringify(pm)} isn't a plain pnpm version`)
  return m[1]
}

/** pnpm `version` from corepack's cache (downloaded if missing: a download only, run by nobody here). */
function corepackPnpm(version, home) {
  const corepackHome = `${HOME}/.cache/node/corepack`
  const cjs = `${corepackHome}/v1/pnpm/${version}/bin/pnpm.cjs`
  if (!existsSync(cjs)) {
    run('corepack', ['install', '-g', `pnpm@${version}`], {
      cwd: home,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: home,
        COREPACK_HOME: corepackHome,
        COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
      },
    })
  }
  return cjs
}

/** Runs `script` with zsh in the sandbox `prof`, with `env`; throws with the output's end when it fails. */
function inSandbox(prof, env, script, what) {
  const vars = Object.entries(env).map(([k, v]) => `${k}=${v}`)
  const r = spawnSync(SANDBOX_EXEC, ['-p', prof, '/usr/bin/env', '-i', ...vars, '/bin/zsh', '-fc', script], {
    encoding: 'utf8',
  })
  if (r.status !== 0) {
    const out = `${r.stdout}${r.stderr}`.trim().split('\n').slice(-12).join('\n')
    throw new Error(`${what} failed:\n${out}`)
  }
}

/** The review files that differ between this checkout and origin/main (the agents run under this checkout's). */
function reviewFilesChanged() {
  const files = ['.claude/hooks/review-agent-guard.mjs', '.claude/tools/review-sandbox.mjs', '.claude/agents']
  const r = spawnSync('git', ['diff', '--name-only', 'origin/main', '--', ...files], {
    cwd: REPO,
    encoding: 'utf8',
  })
  return r.status === 0 ? r.stdout.trim().split('\n').filter(Boolean) : files
}

function prepare(ref, { fetch = false, root = REVIEW_ROOT } = {}) {
  if (!existsSync(SANDBOX_EXEC)) throw new Error(`${SANDBOX_EXEC} is missing (macOS only)`)
  const sha = git(['rev-parse', '--verify', `${ref}^{commit}`])
  const gitDir = realpathSync(posix.resolve(REPO, git(['rev-parse', '--git-common-dir'])))
  const mainPnpm = pnpmVersion(git(['show', 'origin/main:package.json']), 'origin/main')
  remove(root)
  mkdirSync(root, { mode: 0o700 })
  chmodSync(root, 0o700)
  const run = `${root}/run-${randomBytes(8).toString('hex')}`
  mkdirSync(run, { mode: 0o700 })
  for (const dir of [root, run]) if (folderProblem(dir)) throw new Error(folderProblem(dir))
  const l = layout(run)
  mkdirSync(l.tmp, { recursive: true })
  mkdirSync(l.bin)
  git(['worktree', 'add', '--detach', '--quiet', l.wt, sha])

  // corepack and the fetch get a home of their own, outside the review folder.
  const prepHome = realpathSync(mkdtempSync(`${tmpdir()}/ow-review-prep-`))
  try {
    const pnpmCjs = corepackPnpm(pnpmVersion(readFileSync(`${l.wt}/package.json`, 'utf8'), ref), prepHome)
    writeFileSync(`${l.bin}/pnpm`, `#!/bin/sh\nexec ${process.execPath} ${pnpmCjs} "$@"\n`, { mode: 0o755 })

    const store = `${HOME}/Library/pnpm/store`
    if (fetch) {
      // Missing packages from the registry: origin/main's pnpm (not the branch's), no .pnpmfile, no scripts, no
      // ~/.npmrc, and in a sandbox of its own: HTTPS out, writes only to the store and its home.
      if (existsSync(`${l.wt}/.npmrc`))
        throw new Error('the copy has an .npmrc: --fetch refused (it can redirect the registry)')
      const mainCjs = corepackPnpm(mainPnpm, prepHome)
      inSandbox(
        profile({ run, git: gitDir, mode: 'fetch', store, fetchHome: prepHome }),
        { HOME: prepHome, TMPDIR: `${prepHome}/`, PATH: '/usr/local/bin:/usr/bin:/bin' },
        `cd ${quote(l.wt)} && ${process.execPath} ${quote(mainCjs)} fetch --ignore-pnpmfile --ignore-scripts ` +
          `--config.package-import-method=clone --config.store-dir=${quote(store)}`,
        'the fetch (in its sandbox)',
      )
    }

    // The install, in the sandbox: the store readable, its projects/ list writable.
    inSandbox(
      profile({ run, git: gitDir, mode: 'install', store }),
      environment({ run }),
      `cd ${quote(l.wt)} && pnpm install --offline --frozen-lockfile --config.package-import-method=clone ` +
        `--config.store-dir=${quote(store)}`,
      'the install in the sandbox (missing packages? prepare again with --fetch)',
    )
  } finally {
    rmSync(prepHome, { recursive: true, force: true })
  }
  // Only now is the copy usable: the guard refuses Bash until the state says the install finished.
  writeFileSync(
    `${root}/state.json`,
    `${JSON.stringify({ sha, ref, git: gitDir, run, installed: true, preparedAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  )
  return { sha, wt: l.wt, changed: reviewFilesChanged() }
}

/** Problems that stop a PR: REF isn't the prepared commit, or the checkout has changes the agents never saw. */
function verify(ref, root = REVIEW_ROOT) {
  const state = readState(root)
  if (state.problem) return [`no usable review copy: ${state.problem}`]
  const problems = []
  const sha = git(['rev-parse', '--verify', `${ref}^{commit}`])
  if (sha !== state.sha)
    problems.push(`${ref} is ${sha.slice(0, 12)}, the copy is of ${state.sha.slice(0, 12)}`)
  const dirty = git(['status', '--porcelain', '--untracked-files=normal'])
  if (dirty) problems.push(`the checkout has uncommitted changes:\n${dirty}`)
  return problems
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const [cmd, ...args] = process.argv.slice(2)
  const ref = args.find((a) => !a.startsWith('--')) ?? 'HEAD'
  try {
    if (cmd === 'prepare') {
      const { sha, wt, changed } = prepare(ref, { fetch: args.includes('--fetch') })
      console.log(`Review copy of ${ref} (${sha.slice(0, 12)}) ready in ${wt}.`)
      if (changed.length)
        console.log(
          `Note: the agents run under THIS checkout's guard, sandbox and agent files, which differ from origin/main ` +
            `(${changed.join(', ')}). Unless the branch under review is the one changing them, switch this checkout ` +
            'to main before starting the agents.',
        )
    } else if (cmd === 'verify') {
      const problems = verify(ref)
      if (problems.length) {
        console.error(`Not the prepared state:\n- ${problems.join('\n- ')}`)
        process.exit(1)
      }
      console.log(
        `${ref} is the prepared commit (${readState().sha.slice(0, 12)}), and the checkout is clean.`,
      )
    } else if (cmd === 'remove') {
      const killed = remove()
      console.log(
        `Review copy removed${killed.length ? `; stopped leftover processes ${killed.join(', ')}` : ''}.`,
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
