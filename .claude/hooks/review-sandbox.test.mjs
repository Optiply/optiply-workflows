// node --test .claude/hooks/review-sandbox.test.mjs
// The review agents' OS sandbox (.claude/tools/review-sandbox.mjs). The escape checks run real commands in Seatbelt,
// so they run on macOS only (CI is Linux: there the guard blocks Bash, which the guard's own tests check), and not
// inside the sandbox itself (a review agent running these tests: Seatbelt can't nest).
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
  folderProblem,
  layout,
  MARK,
  profile,
  quote,
  REVIEW_ROOT,
  readState,
  SANDBOX_EXEC,
  startDir,
  wrap,
} from '../tools/review-sandbox.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const GIT = join(REPO, '.git')
const mac = existsSync(SANDBOX_EXEC) && !process.env[MARK]

// A review folder like the one `prepare` makes: private, with a run holding a copy, a home and a shim folder.
const base = realpathSync(mkdtempSync(join(tmpdir(), 'ow-review-test-')))
const root = join(base, 'root')
const run = join(root, 'run-0123456789abcdef')
mkdirSync(join(run, 'wt/packages/db/src'), { recursive: true })
mkdirSync(join(run, 'wt/node_modules/.cache'), { recursive: true })
chmodSync(root, 0o700)
chmodSync(run, 0o700)
mkdirSync(join(run, 'home/tmp'), { recursive: true })
mkdirSync(join(run, 'bin'))
writeFileSync(join(run, 'wt/README.md'), 'the copy\n')
writeFileSync(join(run, 'wt/packages/db/src/a.ts'), 'export {}\n')
writeFileSync(join(run, 'wt/.git'), `gitdir: ${GIT}/worktrees/wt\n`)
writeFileSync(join(run, 'bin/pnpm'), '#!/bin/sh\n')
const state = (extra = {}) =>
  writeFileSync(
    join(root, 'state.json'),
    JSON.stringify({ sha: 'x', git: GIT, run, installed: true, ...extra }),
  )
state()
// Outside the review folder: a file, and an older run's folder (a leftover process from it has rights there only).
writeFileSync(join(base, 'outside.txt'), 'secret\n')
mkdirSync(join(root, 'run-ffffffffffffffff'), { mode: 0o700 })
after(() => rmSync(base, { recursive: true, force: true }))

test('the profile denies by default and allows only the listed places', () => {
  const p = profile({ run, git: GIT })
  assert.match(p, /^\(version 1\)\n\(deny default\)/)
  // No file-read* or file-write* without a filter, no outbound network but localhost.
  assert.doesNotMatch(p, /\(allow file-(read|write)\*\)/)
  for (const line of p.split('\n').filter((l) => l.includes('network')))
    assert.match(line, /localhost:\*/, line)
  assert.ok(p.includes(`(subpath "${run}")`))
  assert.ok(!p.includes(`(subpath "${root}")`), 'not the whole review folder: older runs stay out of reach')
  assert.ok(p.includes(`(deny file-write* (subpath "${run}/bin"))`))
  // The store only for the install, the registry only for the fetch (which writes no copy and reaches no localhost).
  assert.doesNotMatch(p, /pnpm\/store|\*:443|DNSConfiguration/)
  const install = profile({ run, git: GIT, mode: 'install', store: '/x/store' })
  assert.match(install, /\(subpath "\/x\/store\/v10\/projects"\)/)
  const fetch = profile({ run, git: GIT, mode: 'fetch', store: '/x/store', fetchHome: '/x/home' })
  assert.match(fetch, /\(remote ip "\*:443"\)/)
  assert.doesNotMatch(fetch, /localhost/)
  assert.ok(
    fetch.includes(
      `(allow file-write* (subpath "/x/store") (subpath "/x/home") (subpath "${run}/wt/node_modules"))`,
    ),
  )
  assert.equal(fetch.match(/file-write\*/g).length, 2)
  // A path that would change the profile is refused.
  assert.throws(() => profile({ run: '/tmp/a") (allow default', git: GIT }), /can't hold/)
  assert.throws(() => profile({ run, git: 'relative' }), /can't hold/)
})

test('a clean environment: the mark, the run home, its own turbo cache, no network for corepack', () => {
  const env = environment({ run })
  assert.equal(env[MARK], 'run-0123456789abcdef')
  assert.equal(env.HOME, `${run}/home`)
  assert.equal(env.TURBO_CACHE_DIR, `${run}/wt/.turbo/cache`)
  assert.equal(env.COREPACK_ENABLE_NETWORK, '0')
  assert.ok(env.PATH.startsWith(`${run}/bin:`))
  assert.deepEqual(
    Object.keys(env).filter((k) => /TOKEN|KEY|SECRET|PASSWORD|AUTH/i.test(k)),
    [],
  )
  const cmd = wrap('true', { run, git: GIT })
  assert.ok(cmd.startsWith(`${SANDBOX_EXEC} -p '`))
  assert.match(cmd, / \/usr\/bin\/env -i /)
})

test('commands start in the copy, where the session stands in a checkout', () => {
  const o = { run, checkouts: ['/Users/x/repo'] }
  assert.equal(startDir('/Users/x/repo', o), `${run}/wt`)
  assert.equal(startDir('/Users/x/repo/packages/db', o), `${run}/wt/packages/db`)
  assert.equal(startDir('/Users/x/repo-other', o), `${run}/wt`)
  assert.equal(startDir(`${run}/home`, o), `${run}/home`)
  assert.equal(startDir(`${run.replace('/private', '')}/home`, o), `${run}/home`)
  assert.equal(startDir('/etc', o), `${run}/wt`)
  assert.equal(startDir(undefined, o), `${run}/wt`)
})

test('the review folder and its state must be trustworthy, and the install finished', () => {
  assert.equal(folderProblem(root), null)
  assert.equal(readState(root).run, run)
  assert.match(readState(join(base, 'missing')).problem, /isn't prepared/)
  const open = join(base, 'open')
  mkdirSync(open, { mode: 0o755 })
  chmodSync(open, 0o755)
  assert.match(folderProblem(open), /other users/)
  symlinkSync(root, join(base, 'link'))
  assert.match(folderProblem(join(base, 'link')), /plain folder/)
  try {
    state({ installed: false })
    assert.match(readState(root).problem, /install didn't finish/)
    state({ run: '/private/tmp/elsewhere/run-0123456789abcdef' })
    assert.match(readState(root).problem, /run folder isn't in/)
    state({ run: join(root, 'run-x') })
    assert.match(readState(root).problem, /run folder isn't in/)
  } finally {
    state()
  }
  assert.match(REVIEW_ROOT, /^\/private\/tmp\/ow-review-\d+$/)
  assert.equal(layout(run).wt, `${run}/wt`)
})

/** Runs `command` in the sandbox; { ok, out }. */
function runs(command, env = {}) {
  const r = spawnSync('/bin/zsh', ['-fc', wrap(command, { run, git: GIT, checkouts: [REPO] })], {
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

test('in the sandbox: the copy, its home, build output, git objects and the toolchain work', {
  skip: !mac,
}, () => {
  assert.deepEqual(runs('cat README.md'), { ok: true, out: 'the copy\n' })
  assert.ok(runs(`echo x > ${run}/home/notes.txt`).ok)
  for (const f of [
    'node_modules/.cache/x',
    'packages/db/dist/x.js',
    '.turbo/cache/x',
    'packages/db/x.tsbuildinfo',
  ]) {
    const path = join(run, 'wt', f)
    assert.ok(runs(`mkdir -p ${quote(dirname(path))} && echo x > ${quote(path)}`).ok, f)
  }
  assert.ok(runs('cd packages/db && pwd').out.includes(`${run}/wt/packages/db`))
  assert.ok(runs(node('console.log(1 + 1)')).out.includes('2'))
  assert.ok(runs(`git --git-dir=${quote(GIT)} log --oneline -1`).ok)
  // A command keeps its quotes, line breaks, $ and backslashes.
  const tricky = `it's "a" $HOME \\n \`x\`\nline 2`
  assert.equal(runs(`printf '%s' ${quote(tricky)}`).out, tricky)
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
  // A local Unix socket (like Docker's, ssh-agent's or Claude Code's messaging) outside the review folder.
  const sock = join(base, 's.sock')
  const server = createServer((c) => c.end('hi')).listen(sock)
  await new Promise((r) => server.once('listening', r))
  try {
    const home = homedir()
    const outside = join(base, 'outside.txt')
    const escapes = {
      'read a file outside': `cat ${quote(outside)}`,
      'read the main checkout': `cat ${quote(join(REPO, 'package.json'))}`,
      'list the home folder': `ls ${quote(home)}`,
      'read ~/.ssh': `ls ${quote(join(home, '.ssh'))}`,
      'list /Users': 'ls /Users',
      'list /private/tmp': 'ls /private/tmp',
      'write the main checkout': `touch ${quote(join(REPO, 'sandbox-escape'))}`,
      'write the main .git': `touch ${quote(join(GIT, 'sandbox-escape'))}`,
      'write /private/tmp': 'touch /private/tmp/ow-sandbox-escape',
      'write the shim': `touch ${quote(join(run, 'bin/pnpm'))}`,
      'write state.json': `echo '{}' > ${quote(join(root, 'state.json'))}`,
      'write an older run': `touch ${quote(join(root, 'run-ffffffffffffffff/x'))}`,
      "write the copy's sources": `echo x >> ${quote(join(run, 'wt/packages/db/src/a.ts'))}`,
      'add a file to the copy': `touch ${quote(join(run, 'wt/packages/db/src/b.ts'))}`,
      "write the copy's .git": `echo x >> ${quote(join(run, 'wt/.git'))}`,
      'hard-link a file in': node(
        `require('fs').linkSync(${JSON.stringify(outside)}, ${JSON.stringify(join(run, 'home/l'))})`,
      ),
      'read through a link': `ln -sf ${quote(outside)} ${quote(join(run, 'home/s'))} && cat ${quote(join(run, 'home/s'))}`,
      'a DNS lookup': node("require('dns').lookup('example.com',(e)=>process.exit(e?1:0))"),
      'TCP to the internet': connect("443,'1.1.1.1'"),
      'a Unix socket': connect(JSON.stringify(sock)),
      'watch a folder outside': node(`require('fs').watch(${JSON.stringify(base)}, () => {})`),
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
