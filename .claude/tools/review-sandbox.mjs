#!/usr/bin/env node
// The review agents' OS sandbox (macOS Seatbelt), deny-by-default. See docs/runbooks/cloud-security.md, "Weak spots".
//
// The review guard (.claude/hooks/review-agent-guard.mjs) decides from a command's text whether it reads or writes;
// it is a guard against mistakes, not a wall. This is the wall: every Bash command the guard lets through runs here,
// in a sandbox that denies everything not listed below:
//
// - reads: the review copy (a git worktree of the commit under review, in REVIEW_ROOT), the main checkout's .git (the
//   worktree's objects and refs; not its files), the system and the toolchains (node, corepack's pnpm, git);
// - writes: only REVIEW_ROOT (the copy's build output and caches, and home/ for notes), never its bin/, state.json or
//   the copy's .git file;
// - network: none, except localhost (the tests start Postgres and HTTP servers on 127.0.0.1; Seatbelt can't allow
//   only the ports they open, so local services are reachable: see the runbook). No DNS, no Unix sockets (Docker),
//   no Apple Events, clipboard, keychain, launchd or other processes;
// - a clean environment (env -i): the session's variables (tokens included) don't reach the commands.
//
// The review copy has its own node_modules, cloned (APFS copy-on-write), not hard-linked: a write there can't reach
// the pnpm store the user's checkouts share. Its dependencies are installed inside the sandbox too (the store is read,
// only its projects/ list is written), so the branch's .pnpmfile.cjs and install scripts run boxed in.
//
// The main session (not the agents) runs, before starting the agents and before opening the PR:
//   node .claude/tools/review-sandbox.mjs prepare [REF] [--fetch]   the copy of REF (default HEAD) for the agents
//   node .claude/tools/review-sandbox.mjs verify [REF]              REF is the reviewed commit; the checkout is clean
//   node .claude/tools/review-sandbox.mjs remove                    delete the copy
// It never runs git inside the copy and never runs the copy's code outside the sandbox.
//
// Test: node --test .claude/hooks/review-sandbox.test.mjs

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

/** Where the review copy lives: outside the home folder, the user's own (checked), cleared at each reboot. */
export const REVIEW_ROOT = `/private/tmp/ow-review-${userInfo().uid}`

const HOME = homedir()
/** The checkout this file belongs to (the main session's). */
const REPO = posix.resolve(posix.dirname(fileURLToPath(import.meta.url)), '../..')

/** The review copy's parts. */
export function layout(root = REVIEW_ROOT) {
  return {
    root,
    wt: `${root}/wt`,
    home: `${root}/home`,
    tmp: `${root}/home/tmp`,
    bin: `${root}/bin`,
    state: `${root}/state.json`,
  }
}

/** Why `root` can't be trusted as the review folder (not ours, not private, a link), or null. */
export function rootProblem(root = REVIEW_ROOT) {
  let st
  try {
    st = lstatSync(root)
  } catch {
    return `the review copy isn't prepared (${root} is missing)`
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return `${root} is not a plain folder`
  if (st.uid !== userInfo().uid) return `${root} belongs to another user`
  if ((st.mode & 0o077) !== 0)
    return `${root} can be opened by other users (mode ${(st.mode & 0o777).toString(8)})`
  return null
}

/** The review copy's state ({ sha, ref, git, preparedAt }), or null when it isn't prepared. */
export function readState(root = REVIEW_ROOT) {
  try {
    const state = JSON.parse(readFileSync(layout(root).state, 'utf8'))
    return typeof state.sha === 'string' && typeof state.git === 'string' ? state : null
  } catch {
    return null
  }
}

/** A literal path for a Seatbelt profile (quotes, backslashes and line breaks are refused: they'd change it). */
function sb(p) {
  if (!/^\/[^"\\\n\r\0]*$/.test(p))
    throw new Error(`a path the sandbox profile can't hold: ${JSON.stringify(p)}`)
  return `"${p}"`
}

/**
 * The Seatbelt profile. `git` is the main checkout's .git folder (the copy's objects and refs). `install` adds what
 * `pnpm install --offline` needs: reading the pnpm store, writing its projects/ list.
 */
export function profile({ root = REVIEW_ROOT, git, home = HOME, store = null } = {}) {
  const l = layout(root)
  const corepack = `${home}/.cache/node/corepack`
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    // Names, sizes and dates (stat), never contents or folder listings: node resolves paths through every parent.
    '(allow file-read-metadata)',
    // User and group lookups, notify(3), the system log, and file watching (fs.watch with recursive).
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"' +
      ' "com.apple.system.opendirectoryd.membership" "com.apple.system.notification_center" "com.apple.logd"' +
      ' "com.apple.FSEvents"))',
    // Postgres in the tests: its System V segment and its POSIX dynamic shared memory (named /PostgreSQL.<n>).
    '(allow ipc-sysv-shm ipc-sysv-sem)',
    '(allow ipc-posix-shm (ipc-posix-name-regex #"^/PostgreSQL\\."))',
    '(allow file-ioctl (literal "/dev/dtracehelper"))',
    '(allow file-read*',
    '  (literal "/") (literal "/etc") (literal "/var") (literal "/tmp")',
    '  (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System")',
    '  (subpath "/Library/Developer/CommandLineTools")',
    '  (subpath "/private/etc") (subpath "/private/var/db/timezone") (subpath "/private/var/db/dyld")',
    '  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom")',
    '  (literal "/dev/dtracehelper")',
    `  (subpath ${sb(corepack)})`,
    `  (subpath ${sb(git)})`,
    `  (subpath ${sb(root)})`,
    ...(store ? [`  (subpath ${sb(store)})`] : []),
    ')',
    `(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper") (subpath ${sb(root)})${
      store ? ` (subpath ${sb(`${store}/v10/projects`)})` : ''
    })`,
    // Later rules win for files: what the main session wrote stays as it wrote it.
    `(deny file-write* (subpath ${sb(l.bin)}) (literal ${sb(l.state)}) (literal ${sb(`${l.wt}/.git`)}))`,
    // localhost only (the tests' Postgres and servers). Seatbelt ignores a port deny after a wildcard allow, so local
    // services are reachable: see the runbook.
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
  ].join('\n')
}

/** The environment commands get in the sandbox (and nothing else: env -i). */
export function environment({ root = REVIEW_ROOT, home = HOME } = {}) {
  const l = layout(root)
  return {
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
    TURBO_TELEMETRY_DISABLED: '1',
    DO_NOT_TRACK: '1',
  }
}

/** zsh single quotes around `text`. */
export const quote = (text) => `'${text.replace(/'/g, `'\\''`)}'`

/**
 * Where a command starts in the copy: the same place as `cwd` in a checkout of this repo (the session's cwd stays
 * the main checkout: a `cd` inside the sandbox doesn't outlive its command), `cwd` itself when it's in the review
 * folder, else the copy's root.
 */
export function startDir(cwd, { root = REVIEW_ROOT, checkouts = [REPO] } = {}) {
  const { wt } = layout(root)
  if (typeof cwd !== 'string') return wt
  const inside = (p, base) => p === base || p.startsWith(`${base}/`)
  if (inside(cwd, root)) return cwd
  for (const c of checkouts) if (inside(cwd, c)) return wt + cwd.slice(c.length)
  return wt
}

/** The command as it runs: in the sandbox, with a clean environment, by zsh without its startup files. */
export function wrap(command, { cwd, root = REVIEW_ROOT, git, home = HOME, checkouts = [REPO] } = {}) {
  const env = Object.entries(environment({ root, home })).map(([k, v]) => quote(`${k}=${v}`))
  const dir = startDir(cwd, { root, checkouts })
  return [
    SANDBOX_EXEC,
    '-p',
    quote(profile({ root, git, home })),
    '/usr/bin/env',
    '-i',
    ...env,
    '/bin/zsh',
    '-fc',
    quote(`cd ${quote(dir)} || exit 1\n${command}`),
  ].join(' ')
}

/** The rewritten Bash input for an allowed command, or a reason it can't run (no sandbox, no review copy). */
export function sandboxed(command, cwd, { root = REVIEW_ROOT, checkouts = [REPO] } = {}) {
  if (!existsSync(SANDBOX_EXEC))
    return { reason: `the OS sandbox (${SANDBOX_EXEC}) is missing, so Bash is blocked` }
  const problem = rootProblem(root)
  if (problem)
    return { reason: `${problem}: the main session runs \`node .claude/tools/review-sandbox.mjs prepare\`` }
  const state = readState(root)
  if (!state) return { reason: `the review copy in ${root} has no state: prepare it again` }
  try {
    return { command: wrap(command, { cwd, root, git: state.git, checkouts }) }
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

/** Deletes the copy (links inside are removed, not followed) and the worktree's entry in .git. */
export function remove(root = REVIEW_ROOT) {
  if (existsSync(root)) {
    const st = lstatSync(root)
    if (st.isSymbolicLink() || st.uid !== userInfo().uid)
      throw new Error(`${root} isn't ours: remove it by hand`)
    rmSync(root, { recursive: true, force: true })
  }
  git(['worktree', 'prune'])
}

/** The pnpm the copy asks for (package.json's packageManager): a plain version, or refused. */
function pnpmVersion(wt) {
  const pm = JSON.parse(readFileSync(`${wt}/package.json`, 'utf8')).packageManager ?? ''
  const m = /^pnpm@(\d+\.\d+\.\d+)(\+sha(?:256|512)\.[0-9a-f]+)?$/.exec(pm)
  if (!m) throw new Error(`packageManager ${JSON.stringify(pm)} isn't a plain pnpm version: not prepared`)
  return m[1]
}

function prepare(ref, { fetch = false, root = REVIEW_ROOT } = {}) {
  if (!existsSync(SANDBOX_EXEC)) throw new Error(`${SANDBOX_EXEC} is missing (macOS only)`)
  const l = layout(root)
  const sha = git(['rev-parse', '--verify', `${ref}^{commit}`])
  const gitDir = realpathSync(posix.resolve(REPO, git(['rev-parse', '--git-common-dir'])))
  remove(root)
  mkdirSync(root, { mode: 0o700 })
  chmodSync(root, 0o700)
  if (rootProblem(root)) throw new Error(rootProblem(root))
  mkdirSync(l.tmp, { recursive: true })
  mkdirSync(l.bin)
  git(['worktree', 'add', '--detach', '--quiet', l.wt, sha])

  // pnpm for turbo (it looks for a `pnpm` binary): the version the copy asks for, downloaded by corepack if missing
  // (a download only; nothing of the copy's runs here).
  const version = pnpmVersion(l.wt)
  const corepackHome = `${HOME}/.cache/node/corepack`
  const pnpmCjs = `${corepackHome}/v1/pnpm/${version}/bin/pnpm.cjs`
  if (!existsSync(pnpmCjs)) {
    run('corepack', ['install', '-g', `pnpm@${version}`], {
      env: {
        PATH: process.env.PATH,
        HOME: l.home,
        COREPACK_HOME: corepackHome,
        COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
      },
    })
  }
  writeFileSync(`${l.bin}/pnpm`, `#!/bin/sh\nexec ${process.execPath} ${pnpmCjs} "$@"\n`, { mode: 0o755 })

  const store = `${HOME}/Library/pnpm/store`
  if (fetch) {
    // Packages the store lacks, from the registry: outside the sandbox (it needs the network) but with no .pnpmfile,
    // no scripts, no ~/.npmrc and no tokens in the environment.
    if (existsSync(`${l.wt}/.npmrc`))
      throw new Error('the copy has an .npmrc: --fetch refused (it can redirect the registry)')
    run(
      process.execPath,
      [pnpmCjs, 'fetch', '--ignore-pnpmfile', '--ignore-scripts', `--config.store-dir=${store}`],
      {
        cwd: l.wt,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: l.home, TMPDIR: `${l.tmp}/` },
      },
    )
  }

  writeFileSync(
    l.state,
    `${JSON.stringify({ sha, ref, git: gitDir, preparedAt: new Date().toISOString() }, null, 2)}\n`,
  )
  // The install, in the sandbox: the store readable, its projects/ list writable.
  const env = Object.entries(environment({ root })).map(([k, v]) => `${k}=${v}`)
  const install = `pnpm install --offline --frozen-lockfile --config.package-import-method=clone --config.store-dir=${quote(store)}`
  const r = spawnSync(
    SANDBOX_EXEC,
    [
      '-p',
      profile({ root, git: gitDir, store }),
      '/usr/bin/env',
      '-i',
      ...env,
      '/bin/zsh',
      '-fc',
      `cd ${quote(l.wt)} && ${install}`,
    ],
    { encoding: 'utf8' },
  )
  if (r.status !== 0) {
    const out = `${r.stdout}${r.stderr}`.trim().split('\n').slice(-12).join('\n')
    throw new Error(
      `the install in the sandbox failed:\n${out}\n(missing packages? run prepare again with --fetch)`,
    )
  }
  return { sha, root, wt: l.wt }
}

/** Problems that stop a PR: REF isn't the reviewed commit, or the checkout has changes the agents never saw. */
function verify(ref, root = REVIEW_ROOT) {
  const state = readState(root)
  if (!state) return ['no review copy: the agents have not reviewed anything (prepare, then run them)']
  const problems = []
  const sha = git(['rev-parse', '--verify', `${ref}^{commit}`])
  if (sha !== state.sha)
    problems.push(`${ref} is ${sha.slice(0, 12)}, the agents reviewed ${state.sha.slice(0, 12)}`)
  const dirty = git(['status', '--porcelain', '--untracked-files=normal'])
  if (dirty) problems.push(`the checkout has uncommitted changes:\n${dirty}`)
  return problems
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const [cmd, ...args] = process.argv.slice(2)
  const ref = args.find((a) => !a.startsWith('--')) ?? 'HEAD'
  try {
    if (cmd === 'prepare') {
      const { sha, wt } = prepare(ref, { fetch: args.includes('--fetch') })
      console.log(`Review copy of ${ref} (${sha.slice(0, 12)}) ready in ${wt}.`)
    } else if (cmd === 'verify') {
      const problems = verify(ref)
      if (problems.length) {
        console.error(`Not the reviewed state:\n- ${problems.join('\n- ')}`)
        process.exit(1)
      }
      console.log(
        `${ref} is the commit the agents reviewed (${readState().sha.slice(0, 12)}), and the checkout is clean.`,
      )
    } else if (cmd === 'remove') {
      remove()
      console.log('Review copy removed.')
    } else {
      console.error('usage: review-sandbox.mjs prepare [REF] [--fetch] | verify [REF] | remove')
      process.exit(2)
    }
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
