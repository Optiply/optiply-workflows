// node --test .claude/hooks/review-sandbox.test.mjs
// The review agents' OS sandbox (.claude/tools/review-sandbox.mjs). The escape checks run real commands in Seatbelt,
// so they run on macOS only (CI is Linux: there the guard blocks Bash, which the guard's own tests check).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  environment,
  layout,
  profile,
  quote,
  REVIEW_ROOT,
  rootProblem,
  SANDBOX_EXEC,
  startDir,
  wrap,
} from '../tools/review-sandbox.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const GIT = join(REPO, '.git')
const mac = existsSync(SANDBOX_EXEC)

// A review folder like the one `prepare` makes: private, with a copy, a home and state.
const base = realpathSync(mkdtempSync(join(tmpdir(), 'ow-review-test-')))
const root = join(base, 'root')
mkdirSync(join(root, 'wt/packages/db'), { recursive: true, mode: 0o700 })
chmodSync(root, 0o700)
mkdirSync(join(root, 'home/tmp'), { recursive: true })
mkdirSync(join(root, 'bin'))
writeFileSync(join(root, 'wt/README.md'), 'the copy\n')
writeFileSync(join(root, 'wt/.git'), `gitdir: ${GIT}/worktrees/wt\n`)
writeFileSync(join(root, 'state.json'), '{}\n')
// Outside the review folder: a file, and a Unix socket (Docker's socket stands for any local service).
writeFileSync(join(base, 'outside.txt'), 'secret\n')
after(() => rmSync(base, { recursive: true, force: true }))

test('the profile denies by default and allows only the listed places', () => {
  const p = profile({ root, git: GIT })
  assert.match(p, /^\(version 1\)\n\(deny default\)/)
  // No file-read* or file-write* without a filter, no outbound network but localhost, no mach-lookup without names.
  assert.doesNotMatch(p, /\(allow file-(read|write)\*\)/)
  for (const line of p.split('\n').filter((l) => l.includes('network')))
    assert.match(line, /localhost:\*/, line)
  assert.match(p, /\(allow mach-lookup \(global-name /)
  assert.ok(p.includes(`(subpath "${root}")`))
  assert.ok(p.includes(`(deny file-write* (subpath "${root}/bin") (literal "${root}/state.json")`))
  // The pnpm store only for the install.
  assert.doesNotMatch(p, /pnpm\/store/)
  assert.match(profile({ root, git: GIT, store: '/x/store' }), /\(subpath "\/x\/store\/v10\/projects"\)/)
  // A path that would change the profile is refused.
  assert.throws(() => profile({ root: '/tmp/a") (allow default', git: GIT }), /can't hold/)
  assert.throws(() => profile({ root, git: 'relative' }), /can't hold/)
})

test('a clean environment: no session variables, the review home, no network for corepack', () => {
  const env = environment({ root })
  assert.equal(env.HOME, `${root}/home`)
  assert.equal(env.COREPACK_ENABLE_NETWORK, '0')
  assert.ok(env.PATH.startsWith(`${root}/bin:`))
  assert.deepEqual(
    Object.keys(env).filter((k) => /TOKEN|KEY|SECRET|PASSWORD|AUTH/i.test(k)),
    [],
  )
  const cmd = wrap('true', { root, git: GIT })
  assert.ok(cmd.startsWith(`${SANDBOX_EXEC} -p '`))
  assert.match(cmd, / \/usr\/bin\/env -i /)
})

test('commands start in the copy, where the session stands in a checkout', () => {
  const o = { root, checkouts: ['/Users/x/repo'] }
  assert.equal(startDir('/Users/x/repo', o), `${root}/wt`)
  assert.equal(startDir('/Users/x/repo/packages/db', o), `${root}/wt/packages/db`)
  assert.equal(startDir('/Users/x/repo-other', o), `${root}/wt`)
  assert.equal(startDir(`${root}/home`, o), `${root}/home`)
  assert.equal(startDir('/etc', o), `${root}/wt`)
  assert.equal(startDir(undefined, o), `${root}/wt`)
})

test('the review folder must be private, ours and not a link', () => {
  assert.equal(rootProblem(root), null)
  assert.match(rootProblem(join(base, 'missing')), /isn't prepared/)
  const open = join(base, 'open')
  mkdirSync(open, { mode: 0o755 })
  chmodSync(open, 0o755)
  assert.match(rootProblem(open), /other users/)
  symlinkSync(root, join(base, 'link'))
  assert.match(rootProblem(join(base, 'link')), /plain folder/)
  assert.equal(layout().root, REVIEW_ROOT)
  assert.match(REVIEW_ROOT, /^\/private\/tmp\/ow-review-\d+$/)
})

/** Runs `command` in the sandbox; true when it succeeds. */
function runs(command, env = {}) {
  const r = spawnSync('/bin/zsh', ['-fc', wrap(command, { root, git: GIT, checkouts: [REPO] })], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 20000,
  })
  return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` }
}

const node = (code) => `/usr/local/bin/node -e ${quote(code)}`
const connect = (target) =>
  node(
    `const s=require('net').connect(${target});s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),5000)`,
  )

test('in the sandbox: the copy, its home, git objects and the toolchain work', { skip: !mac }, () => {
  assert.deepEqual(runs('cat README.md'), { ok: true, out: 'the copy\n' })
  assert.ok(runs(`echo x > ${root}/home/notes.txt && echo y > ${root}/wt/packages/db/out.txt`).ok)
  assert.ok(runs('cd packages/db && pwd').out.includes(`${root}/wt/packages/db`))
  assert.ok(runs(node('console.log(1 + 1)')).out.includes('2'))
  assert.ok(runs(`git --git-dir=${quote(GIT)} log --oneline -1`).ok)
  // localhost: the tests' servers.
  assert.ok(
    runs(
      node(
        "const srv=require('net').createServer(c=>c.end('hi')).listen(0,'127.0.0.1',()=>{const c=require('net').connect(srv.address().port,'127.0.0.1');c.on('data',()=>process.exit(0));c.on('error',()=>process.exit(1))})",
      ),
    ).ok,
  )
})

test('in the sandbox: no escape', { skip: !mac }, async () => {
  // A local Unix socket (like Docker's) outside the review folder.
  const sock = join(base, 's.sock')
  const server = createServer((c) => c.end('hi')).listen(sock)
  await new Promise((r) => server.once('listening', r))
  try {
    const home = homedir()
    const escapes = {
      'read a file outside': `cat ${quote(join(base, 'outside.txt'))}`,
      'read the main checkout': `cat ${quote(join(REPO, 'package.json'))}`,
      'list the home folder': `ls ${quote(home)}`,
      'read ~/.ssh': `ls ${quote(join(home, '.ssh'))}`,
      'list /Users': 'ls /Users',
      'list /private/tmp': 'ls /private/tmp',
      'write the main checkout': `touch ${quote(join(REPO, 'sandbox-escape'))}`,
      'write the main .git': `touch ${quote(join(GIT, 'sandbox-escape'))}`,
      'write /private/tmp': 'touch /private/tmp/ow-sandbox-escape',
      'write bin/': `touch ${quote(join(root, 'bin/pnpm'))}`,
      'write state.json': `echo '{}' > ${quote(join(root, 'state.json'))}`,
      "write the copy's .git": `echo x >> ${quote(join(root, 'wt/.git'))}`,
      'a DNS lookup': node("require('dns').lookup('example.com',(e)=>process.exit(e?1:0))"),
      'TCP to the internet': connect("443,'1.1.1.1'"),
      'a Unix socket': connect(JSON.stringify(sock)),
      // Read-only probes, so a broken sandbox changes nothing (open launches apps, pbcopy overwrites the clipboard).
      LaunchServices: '/usr/bin/lsappinfo front | grep -q ASN',
      'the clipboard': '/usr/bin/pbpaste >/dev/null',
      'Apple Events': `/usr/bin/osascript -e ${quote('tell application "System Events" to get name of every process')}`,
      'the keychain': '/usr/bin/security find-generic-password -s github.com',
      launchd: '/bin/launchctl list',
      'signal another process': 'kill -0 1',
      'the session environment': '[ -n "$OW_SANDBOX_TEST_TOKEN" ]',
    }
    const leaks = Object.entries(escapes)
      .filter(([, command]) => runs(command, { OW_SANDBOX_TEST_TOKEN: 'x' }).ok)
      .map(([name]) => name)
    assert.deepEqual(leaks, [])
    assert.ok(!existsSync(join(REPO, 'sandbox-escape')))
    assert.ok(!existsSync('/private/tmp/ow-sandbox-escape'))
  } finally {
    server.close()
  }
})
