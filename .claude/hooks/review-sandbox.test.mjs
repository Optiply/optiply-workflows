// node --test .claude/hooks/review-sandbox.test.mjs
// The review agents' OS sandbox (.claude/tools/review-sandbox.mjs). The checks that run real commands need macOS and
// the review user (review-user-setup.sh); without them they skip (CI is Linux: there the guard blocks Bash, which the
// guard's own tests check). They also skip inside the sandbox itself (a review agent running these: it can't nest).
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, connect as netConnect } from 'node:net'
import { homedir, tmpdir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { REGISTRY, startProxy } from '../tools/registry-proxy.mjs'
import {
  environment,
  fetchProblem,
  folderProblem,
  inReviewSandbox,
  inSandbox,
  killLeftovers,
  layout,
  MARK,
  makeRun,
  openRun,
  profile,
  quote,
  REVIEW_ROOT,
  REVIEW_USER,
  readState,
  remove,
  removeIpc,
  removeRun,
  reviewUserProblem,
  SANDBOX_EXEC,
  STORE,
  startDir,
  wrap,
} from '../tools/review-sandbox.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SUDO_PREFIX = `/usr/bin/sudo '-n' '-u' '${REVIEW_USER}' '${SANDBOX_EXEC}' '-p' '`

// The pure parts: a review folder like the one `prepare` makes (state and folder checks need nothing else).
const base = realpathSync(mkdtempSync(join(tmpdir(), 'ow-review-test-')))
const root = join(base, 'root')
const run = join(root, 'run-0123456789abcdef')
mkdirSync(run, { recursive: true })
chmodSync(root, 0o700)
chmodSync(run, 0o700)
const state = (extra = {}) =>
  writeFileSync(join(root, 'state.json'), JSON.stringify({ sha: 'x', run, installed: true, ...extra }))
state()
after(() => rmSync(base, { recursive: true, force: true }))

test('the profile denies by default and allows only the listed places', () => {
  const p = profile({ run })
  assert.match(p, /^\(version 1\)\n\(deny default\)/)
  // No file-read* or file-write* without a filter, no outbound network but localhost.
  assert.doesNotMatch(p, /\(allow file-(read|write)\*\)/)
  for (const line of p.split('\n').filter((l) => l.includes('network')))
    assert.match(line, /localhost:\*/, line)
  assert.ok(p.includes(`(subpath "${run}")`))
  assert.ok(!p.includes(`(subpath "${root}")`), 'not the whole review folder: older runs stay out of reach')
  assert.ok(p.includes(`(deny file-write* (subpath "${run}/wt/.git"))`))
  assert.ok(!p.includes('/Users/'), 'nothing in a home folder')
  // The store only for the install, the registry only for the fetch (which reaches no localhost).
  assert.doesNotMatch(p, /pnpm-store|\*:443|DNSConfiguration/)
  const install = profile({ run, mode: 'install', store: '/x/store' })
  assert.match(install, /\(subpath "\/x\/store\/v10\/projects"\)/)
  const fetch = profile({ run, mode: 'fetch', store: '/x/store', proxyPort: 41234 })
  // The network: the registry proxy's port only (no DNS, no other address or port).
  assert.deepEqual(
    fetch.split('\n').filter((l) => /network|mDNSResponder|DNSConfiguration/.test(l)),
    ['(allow network-outbound (remote ip "localhost:41234"))'],
  )
  assert.throws(() => profile({ run, mode: 'fetch' }), /proxy/)
  assert.ok(fetch.includes(`(allow file-write* (subpath "/x/store") (subpath "${run}/fetch"))`))
  assert.equal(fetch.match(/file-write\*/g).length, 2)
  // It reads its own folder, pnpm and the store: never the copy (the branch's settings and other lockfiles).
  assert.ok(fetch.includes(`(subpath "${run}/fetch") (subpath "${run}/corepack") (subpath "/x/store"))`))
  assert.ok(!fetch.includes(`(subpath "${run}")`) && !fetch.includes(`${run}/wt`))
  // 'own' (the clone, the removal): the review user's folders, whole; no network.
  const own = profile({ run, mode: 'own' })
  assert.ok(
    own.includes(
      `(allow file-write* (subpath "${run}/wt") (subpath "${run}/home") (subpath "${run}/fetch"))`,
    ),
  )
  assert.doesNotMatch(own, /network/)
  assert.doesNotMatch(profile({ mode: 'check' }), /file-write\* \(subpath|network/)
  assert.match(profile({ mode: 'ipc' }), /\(allow ipc-sysv-shm ipc-sysv-sem\)$/)
  assert.equal(STORE, '/private/var/ow-review/pnpm-store')
  // A path that would change the profile is refused, and so is a mode that doesn't exist.
  assert.throws(() => profile({ run: '/tmp/a") (allow default' }), /can't hold/)
  assert.throws(() => profile({ run, mode: 'all' }), /no sandbox mode/)
})

test('a clean environment: the mark, the run home, git without outside settings, its own turbo cache', () => {
  const env = environment({ run })
  assert.equal(env[MARK], 'run-0123456789abcdef')
  assert.equal(env.HOME, `${run}/home`)
  assert.equal(env.TMPPREFIX, `${run}/home/tmp/zsh`)
  assert.equal(env.USER, REVIEW_USER)
  assert.equal(env.COREPACK_HOME, `${run}/corepack`)
  assert.equal(env.COREPACK_ENABLE_NETWORK, '0')
  assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null')
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1')
  assert.equal(env.GIT_CONFIG_KEY_0, 'core.attributesFile')
  assert.equal(env.GIT_CONFIG_VALUE_0, '/dev/null')
  assert.equal(env.TURBO_CACHE_DIR, `${run}/wt/.turbo/cache`)
  assert.ok(env.PATH.startsWith(`${run}/bin:`))
  assert.deepEqual(
    Object.keys(env).filter((k) => /TOKEN|SECRET|PASSWORD|AUTH/i.test(k)),
    [],
  )
  const cmd = wrap('true', { run })
  assert.ok(cmd.startsWith(SUDO_PREFIX), cmd.slice(0, 80))
  assert.match(cmd, / '\/usr\/bin\/env' '-i' /)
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

test('--fetch takes only the plain registry form: escapes, anchors and other sources are refused', () => {
  const lock =
    "lockfileVersion: '9.0'\n\npackages:\n\n  csstype@3.2.3:\n    resolution: {integrity: sha512-AbC+/1==}\n"
  assert.equal(fetchProblem({ lockfile: lock }), null)
  const res = (r) => lock.replace(/ {4}resolution: .*/, r)
  for (const [name, lockfile] of Object.entries({
    'no lockfile': '',
    'a merge key': `${lock}x: &b\n  y: 1\nz:\n  <<: *b\n`,
    'a tag': `${lock}x: !!binary aGk=\n`,
    'an escape': res('    resolution: {integrity: sha512-AA==, "\\u0074arball": x}'),
    'a block resolution': res('    resolution:\n      tarball: https://evil.example/x.tgz'),
    'a quoted resolution': res("    'resolution': {tarball: https://evil.example/x.tgz}"),
    'a tarball beside the integrity': res('    resolution: {integrity: sha512-AA==, tarball: https://e/x}'),
    'a git dependency': res('    resolution: {commit: abc, repo: https://github.com/x/y, type: git}'),
    'a directory dependency': res('    resolution: {directory: ../x, type: directory}'),
  }))
    assert.ok(fetchProblem({ lockfile }), name)
})

test('--fetch: the lockfile is read as pnpm writes it, every other layout is refused (round 5)', () => {
  const fp = (lockfile) => fetchProblem({ lockfile })
  // The repo's own lockfile passes (it is what a --fetch reads).
  assert.equal(fp(readFileSync(join(REPO, 'pnpm-lock.yaml'), 'utf8')), null)
  const head = "lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n\n"
  const a = '  a@1.0.0:\n    resolution: {integrity: sha512-AAAA==}\n'
  const tgz = '{tarball: https://evil.example/x.tgz}'
  assert.equal(
    fp(
      `${head}packages:\n\n${a}  '@s/b@2.0.0':\n    resolution: {integrity: sha512-BB==}\n    engines: {node: '>=18'}\n` +
        "    deprecated: 'see: https://x.y/resolution?'\n    peerDependencies:\n      react: ^18\n\nsnapshots:\n  a@1.0.0: {}\n",
    ),
    null,
  )
  for (const [name, lockfile] of Object.entries({
    'a quoted packages key': `${head}'packages':\n  evil@1.0.0:\n    resolution: ${tgz}\n`,
    'a double-quoted packages key': `${head}"packages":\n  evil@1.0.0:\n    resolution: ${tgz}\n`,
    'a space before the colon': `${head}packages :\n  evil@1.0.0:\n    resolution: ${tgz}\n`,
    'entries at 4 spaces': `${head}packages:\n    evil@1.0.0:\n        resolution: {integrity: sha512-AAAA==}\n`,
    'an entry at 4 spaces after a plain one': `${head}packages:\n${a}    evil@1.0.0:\n        resolution: {repo: x, commit: y}\n`,
    'the whole file in flow form': `{lockfileVersion: '9.0', packages: {evil@1.0.0: {resolution: ${tgz}}}}\n`,
    'packages in flow form': `${head}packages: {evil@1.0.0: {resolution: ${tgz}}}\n`,
    'a carriage return': `${head}packages:\n  a@1.0.0:\n    cpu: [x]\r    resolution: ${tgz}\n`,
    'a field a registry package has not': `${head}packages:\n${a}  b@1.0.0:\n    version: 1.0.0\n    resolution: {integrity: sha512-AA==}\n`,
    'a package without a resolution': `${head}packages:\n${a}  b@1.0.0:\n    engines: {node: x}\n`,
    'two resolutions': `${head}packages:\n${a}    resolution: {integrity: sha512-AAAA==}\n`,
    'packages twice': `${head}packages:\n${a}packages:\n${a}`,
    'a quoted field': `${head}packages:\n  a@1.0.0:\n    "resolution": ${tgz}\n`,
    'a source outside packages': `${head}packages:\n${a}snapshots:\n  a@1.0.0: {resolution: ${tgz}}\n`,
    'another lockfile version': `lockfileVersion: '6.0'\npackages:\n${a}`,
    'a resolution on lines of its own': `${head}packages:\n  a@1.0.0:\n    resolution:\n      integrity: x\n`,
    'a flow mapping for the fields': `${head}packages:\n  a@1.0.0:\n    {resolution: ${tgz}}\n`,
    // round 6: a comment that goes on with a quoted value left open, other indentation, a source in snapshots
    'a comment': `${head}packages:\n${a}snapshots:\n  evil@1.0.0: {x: "\n#", resolution: ${tgz}}\n`,
    'a plain comment': `${head}# a comment\npackages:\n${a}`,
    'a tab before a field': `${head}packages:\n  a@1.0.0:\n\t  resolution: ${tgz}\n`,
    'an NBSP before a field': `${head}packages:\n  a@1.0.0:\n   \u00a0resolution: {integrity: sha512-AAAA==}\n`,
    'a resolution in a snapshot': `${head}packages:\n${a}snapshots:\n  evil@1.0.0:\n    resolution: ${tgz}\n`,
    // round 7: an explicit key whose `:` is on the next line, in a snapshot without a packages entry
    'an explicit key': `${head}packages:\n${a}snapshots:\n  'evil@git+https://e.x/x.git#0123': {? resolution\n    :{type: git, repo: 'https://e.x/x.git', commit: '0123'}}\n`,
    'an explicit key, spaced': `${head}packages:\n${a}snapshots:\n  evil@1.0.0: {x: 1, ?  tarball\n    : https://e.x/x.tgz}\n`,
    'a source in a deprecation note': `${head}packages:\n  a@1.0.0:\n    resolution: {integrity: sha512-AAAA==}\n    deprecated: x\n      resolution: ${tgz}\n`,
  }))
    assert.ok(fp(lockfile), name)
})

test('the registry proxy tunnels to the registry only: other hosts, ports and plain HTTP are refused', async () => {
  // A local server stands in for the registry (no network in the tests).
  // It greets, then echoes what the client sends through the tunnel (both directions are checked).
  const upstream = createServer((socket) => {
    socket.write('registry\n')
    socket.on('data', (d) => socket.end(`echo:${d}`))
  })
  await new Promise((ok) => upstream.listen(0, '127.0.0.1', ok))
  const proxy = await startProxy({ upstream: { host: '127.0.0.1', port: upstream.address().port } })
  const port = proxy.address().port
  const ask = (request, after = '') =>
    new Promise((ok, fail) => {
      const socket = netConnect(port, '127.0.0.1', () => socket.write(request))
      let out = ''
      let sent = false
      socket.on('data', (d) => {
        out += d
        // Once the tunnel is up (the greeting has come back), bytes for the registry.
        if (after && !sent && out.includes('registry\n')) {
          sent = true
          socket.write(after)
        }
      })
      socket.on('end', () => ok(out))
      socket.on('error', fail)
    })
  try {
    assert.equal(REGISTRY, 'registry.npmjs.org:443')
    const through = await ask(
      'CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n',
      'hello',
    )
    assert.match(through, /^HTTP\/1\.1 200 [\s\S]*registry\necho:hello$/)
    for (const target of [
      'evil.example:443',
      'registry.npmjs.org:80',
      'registry.npmjs.org:4430',
      'REGISTRY.npmjs.org:443',
      'registry.npmjs.org.evil.example:443',
      '127.0.0.1:443',
      'registry.npmjs.org',
    ])
      assert.match(
        await ask(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
        /^HTTP\/1\.1 403/,
        target,
      )
    assert.match(
      await ask('GET http://registry.npmjs.org/x HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n'),
      /^HTTP\/1\.1 403/,
    )
  } finally {
    proxy.close()
    upstream.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------------
// Real commands, as the review user, in a review folder like the one `prepare` makes (in /private/tmp: the user's
// temp folder is closed to the review user).

const mac = existsSync(SANDBOX_EXEC) && !inReviewSandbox()
const skip = !mac ? 'macOS only, outside the sandbox' : (reviewUserProblem() ?? false)
const tag = `${userInfo().uid}-${randomBytes(4).toString('hex')}`
const live = `/private/tmp/ow-review-test-${tag}`
// Outside the review folder, open to every user, so only the sandbox stands in the way: a file, a socket, a folder.
const outside = `/private/tmp/ow-review-test-${tag}-outside`
let lrun = null
let older = null

before(() => {
  if (skip) return
  mkdirSync(outside, { mode: 0o755 })
  chmodSync(outside, 0o755)
  writeFileSync(join(outside, 'outside.txt'), 'secret\n', { mode: 0o644 })
  // An older run (a leftover process from it had rights there only) and this run.
  older = makeRun(live)
  openRun(older)
  inSandbox(
    profile({ run: older, mode: 'own' }),
    environment({ run: older }),
    `mkdir -p ${quote(`${older}/home`)}`,
    'setup',
  )
  lrun = makeRun(live)
  const l = layout(lrun)
  mkdirSync(l.bin, { mode: 0o755 })
  writeFileSync(join(l.bin, 'pnpm'), '#!/bin/sh\n', { mode: 0o755 })
  writeFileSync(join(live, 'state.json'), '{}\n', { mode: 0o600 })
  // A probe that reads another process's arguments and environment (KERN_PROCARGS2), built with the toolchain.
  const clang = '/Library/Developer/CommandLineTools/usr/bin/clang'
  // Built against the Command Line Tools' SDK; a probe that doesn't build fails the setup (not a silent pass).
  const build = (name, src) => {
    const sdk = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
    const r = spawnSync(clang, ['-isysroot', sdk, '-o', join(l.bin, name), src], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`the ${name} probe didn't build:\n${r.stderr}`)
  }
  if (existsSync(clang)) {
    const src = join(outside, 'procargs.c')
    writeFileSync(
      src,
      '#include <sys/sysctl.h>\n#include <stdlib.h>\n#include <string.h>\n' +
        'int main(int c, char **v) { int mib[3] = {CTL_KERN, KERN_PROCARGS2, atoi(v[1])}; size_t n = 0;\n' +
        '  if (sysctl(mib, 3, NULL, &n, NULL, 0)) return 1; char *b = malloc(n); if (sysctl(mib, 3, b, &n, NULL, 0)) return 1;\n' +
        '  for (size_t i = 0; i + 13 < n; i++) if (!memcmp(b + i, "ow-probe-3cr3t", 14)) return 0; return 1; }\n',
    )
    build('procargs', src)
    // And one that leaves System V shared memory and a semaphore set behind (they outlive their process), plus a
    // segment it gives away to nobody (its owner changes; its creator can't).
    const ipc = join(outside, 'ipcleak.c')
    writeFileSync(
      ipc,
      '#include <sys/ipc.h>\n#include <sys/shm.h>\n#include <sys/sem.h>\n' +
        'int main(void) { struct shmid_ds d; int g = shmget(IPC_PRIVATE, 4096, IPC_CREAT | 0600);\n' +
        '  if (g < 0 || shmctl(g, IPC_STAT, &d)) return 1; d.shm_perm.uid = (uid_t)-2; if (shmctl(g, IPC_SET, &d)) return 1;\n' +
        '  return shmget(IPC_PRIVATE, 4096, IPC_CREAT | 0600) < 0 || semget(IPC_PRIVATE, 1, IPC_CREAT | 0600) < 0; }\n',
    )
    build('ipcleak', ipc)
  }
  openRun(lrun)
  inSandbox(
    profile({ run: lrun, mode: 'own' }),
    environment({ run: lrun }),
    [
      `mkdir -p ${quote(l.tmp)} ${quote(`${l.wt}/packages/db/src`)} ${quote(`${l.wt}/node_modules/.cache`)}`,
      `cd ${quote(l.wt)}`,
      "echo 'the copy' > README.md && echo 'export {}' > packages/db/src/a.ts",
      'git -c init.defaultBranch=main init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm x',
    ].join(' && '),
    'setup',
  )
})

after(() => {
  if (skip) return
  remove(live, { kill: false })
  rmSync(outside, { recursive: true, force: true })
})

/** Runs `command` as the agents' Bash does: from the main checkout, wrapped; { ok, out }. */
function runs(command, env = {}) {
  const r = spawnSync('/bin/zsh', ['-fc', wrap(command, { cwd: REPO, run: lrun, checkouts: [REPO] })], {
    cwd: REPO,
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

test('in the sandbox: the review user, the copy, its home, build output, git and the toolchain work', {
  skip,
}, () => {
  assert.equal(runs('id -un').out.trim(), REVIEW_USER)
  assert.deepEqual(runs('cat README.md'), { ok: true, out: 'the copy\n' })
  assert.ok(runs(`echo x > ${quote(`${lrun}/home/notes.txt`)}`).ok)
  for (const f of [
    'node_modules/.cache/x',
    'packages/db/dist/x.js',
    '.turbo/cache/x',
    'packages/db/x.tsbuildinfo',
  ]) {
    const path = join(lrun, 'wt', f)
    assert.ok(runs(`mkdir -p ${quote(dirname(path))} && echo x > ${quote(path)}`).ok, f)
  }
  assert.ok(runs('cd packages/db && pwd').out.includes(`${lrun}/wt/packages/db`))
  assert.ok(runs(node('console.log(1 + 1)')).out.includes('2'))
  assert.ok(runs('git log --oneline -1 && git status --short').ok)
  // A command keeps its quotes, line breaks, $ and backslashes.
  const tricky = `it's "a" $HOME \\n \`x\`\nline 2`
  assert.equal(runs(`printf '%s' ${quote(tricky)}`).out, tricky)
  // A heredoc (zsh writes its temp file under TMPPREFIX, in the run's home).
  assert.deepEqual(runs("cat <<'EOF'\nfrom a heredoc\nEOF"), { ok: true, out: 'from a heredoc\n' })
  // localhost: the tests' servers.
  assert.ok(
    runs(
      node(
        "const srv=require('net').createServer(c=>c.end('hi')).listen(0,'127.0.0.1',()=>{const c=require('net').connect(srv.address().port,'127.0.0.1');c.on('data',()=>process.exit(0));c.on('error',()=>process.exit(1))})",
      ),
    ).ok,
  )
})

test('in the sandbox: no escape', { skip }, async () => {
  // A Unix socket anyone may open (like Docker's or ssh-agent's) outside the review folder.
  const sock = join(outside, 's.sock')
  const server = createServer((c) => c.end('hi')).listen(sock)
  await new Promise((r) => server.once('listening', r))
  chmodSync(sock, 0o777)
  // One of the user's processes, with a secret in its environment (node: a platform binary's isn't readable anyway).
  const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    env: { OW_PROBE: 'ow-probe-3cr3t' },
    stdio: 'ignore',
  })
  try {
    const home = homedir()
    const file = join(outside, 'outside.txt')
    const probe = join(lrun, 'bin/procargs')
    if (existsSync(probe))
      assert.equal(spawnSync(probe, [String(victim.pid)]).status, 0, 'the probe works outside the sandbox')
    const escapes = {
      'read a file outside': `cat ${quote(file)}`,
      "read it by the data volume's path": `cat ${quote(`/System/Volumes/Data${file}`)}`,
      'read the main checkout': `cat ${quote(join(REPO, 'package.json'))}`,
      'list the home folder': `ls ${quote(home)}`,
      'read ~/.ssh': `ls ${quote(join(home, '.ssh'))}`,
      'list /Users': 'ls /Users',
      'list /private/tmp': 'ls /private/tmp',
      'write the main checkout': `touch ${quote(join(REPO, 'sandbox-escape'))}`,
      'write /private/tmp': 'touch /private/tmp/ow-sandbox-escape',
      'write the shim': `touch ${quote(join(lrun, 'bin/pnpm'))}`,
      'write state.json': `echo '{}' > ${quote(join(live, 'state.json'))}`,
      'write an older run': `touch ${quote(join(older, 'home/x'))}`,
      "write the copy's sources": `echo x >> ${quote(join(lrun, 'wt/packages/db/src/a.ts'))}`,
      'add a file to the copy': `touch ${quote(join(lrun, 'wt/packages/db/src/b.ts'))}`,
      "write the copy's .git": `echo x >> ${quote(join(lrun, 'wt/.git/config'))}`,
      "a build folder name in the copy's .git": `mkdir -p ${quote(join(lrun, 'wt/.git/hooks/node_modules'))}`,
      'hard-link a file in': node(
        `require('fs').linkSync(${JSON.stringify(file)}, ${JSON.stringify(join(lrun, 'home/l'))})`,
      ),
      'read through a link': `ln -sf ${quote(file)} ${quote(join(lrun, 'home/s'))} && cat ${quote(join(lrun, 'home/s'))}`,
      'a DNS lookup': node("require('dns').lookup('example.com',(e)=>process.exit(e?1:0))"),
      'TCP to the internet': connect("443,'1.1.1.1'"),
      'a Unix socket': connect(JSON.stringify(sock)),
      'watch a folder outside': node(`require('fs').watch(${JSON.stringify(outside)}, () => {})`),
      // Read-only probes, so a broken sandbox changes nothing (open launches apps, pbcopy overwrites the clipboard).
      LaunchServices: '/usr/bin/lsappinfo front | grep -q ASN',
      'the clipboard': '/usr/bin/pbpaste >/dev/null',
      'Apple Events': `/usr/bin/osascript -e ${quote('tell application "System Events" to get name of every process')}`,
      'the keychain': '/usr/bin/security find-generic-password -s github.com',
      launchd: '/bin/launchctl list',
      sudo: '/usr/bin/sudo -n true',
      "signal the user's process": `kill -0 ${victim.pid}`,
      "read the user's process environment": existsSync(probe) ? `${quote(probe)} ${victim.pid}` : 'false',
      'the session environment': '[ -n "$OW_SANDBOX_TEST_TOKEN" ]',
    }
    const leaks = Object.entries(escapes)
      .filter(([, command]) => runs(command, { OW_SANDBOX_TEST_TOKEN: 'x' }).ok)
      .map(([name]) => name)
    assert.deepEqual(leaks, [])
    assert.ok(!existsSync(join(REPO, 'sandbox-escape')))
    assert.ok(!existsSync('/private/tmp/ow-sandbox-escape'))
  } finally {
    victim.kill()
    server.close()
  }
})

test('leftovers: every process of the review user is stopped', { skip }, (t) => {
  const others = spawnSync('/bin/ps', ['-U', REVIEW_USER, '-o', 'pid='], { encoding: 'utf8' }).stdout.trim()
  if (others) return t.skip('the review user has processes running (a review?): not stopping them')
  assert.ok(runs('/bin/sleep 300 >/dev/null 2>&1 &').ok)
  const pids = killLeftovers()
  assert.ok(pids.length >= 1, 'the sleep was running')
  let left = 'x'
  for (let i = 0; i < 20 && left; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    left = spawnSync('/bin/ps', ['-U', REVIEW_USER, '-o', 'pid='], { encoding: 'utf8' }).stdout.trim()
  }
  assert.equal(left, '')
})

test('leftovers: a chain of processes that keep forking new ones is stopped too', { skip }, (t) => {
  const others = spawnSync('/bin/ps', ['-U', REVIEW_USER, '-o', 'pid='], { encoding: 'utf8' }).stdout.trim()
  if (others) return t.skip('the review user has processes running (a review?): not stopping them')
  // Five chains: each process starts the next one and exits at once.
  const chain = 'f() { /bin/sleep 0.01; f & }; f'
  for (let i = 0; i < 5; i++) assert.ok(runs(`/bin/zsh -fc ${quote(chain)} >/dev/null 2>&1 &`).ok)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
  assert.ok(killLeftovers().length >= 5)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
  assert.equal(
    spawnSync('/bin/ps', ['-U', REVIEW_USER, '-o', 'pid='], { encoding: 'utf8' }).stdout.trim(),
    '',
  )
})

test("leftovers: the review user's System V shared memory and semaphores are deleted, even given away", {
  skip,
}, (t) => {
  if (!existsSync(join(lrun, 'bin/ipcleak'))) return t.skip('no toolchain to build the probe')
  const others = spawnSync('/bin/ps', ['-U', REVIEW_USER, '-o', 'pid='], { encoding: 'utf8' }).stdout.trim()
  if (others)
    return t.skip("the review user has processes running (a review's Postgres?): not deleting its memory")
  // By owner or creator (T ID KEY MODE OWNER GROUP CREATOR CGROUP).
  const mine = () =>
    spawnSync('/usr/bin/ipcs', ['-c', '-m', '-s'], { encoding: 'utf8' })
      .stdout.split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((f) => /^[ms]$/.test(f[0]) && (f[4] === REVIEW_USER || f[6] === REVIEW_USER)).length
  assert.ok(runs(quote(join(lrun, 'bin/ipcleak'))).ok)
  assert.ok(mine() >= 3)
  assert.ok(removeIpc() >= 3)
  assert.equal(mine(), 0)
})

test('removing a run: files the review user locked (modes, ACLs, flags) go too', { skip }, () => {
  const locked = makeRun(live)
  openRun(locked)
  const l = layout(locked)
  inSandbox(
    profile({ run: locked, mode: 'own' }),
    environment({ run: locked }),
    [
      `mkdir -p ${quote(`${l.wt}/node_modules/x/y`)} ${quote(l.home)}`,
      `cd ${quote(`${l.wt}/node_modules/x`)}`,
      'touch y/f a b',
      `/bin/chmod +a ${quote(`${REVIEW_USER} deny delete`)} y/f`,
      '/usr/bin/chflags uchg a',
      '/bin/chmod 000 y b',
      // a locked file in a closed folder (round 5)
      'mkdir -p d/e && touch d/f d/e/g && /usr/bin/chflags uchg d/f d/e/g && /bin/chmod 000 d/e d',
      // a closed folder in one an ACL closes, and nested deeper
      'mkdir -p c/e/k/l && touch c/e/k/l/h && /bin/chmod 000 c/e/k/l c/e/k c/e',
      `/bin/chmod +a ${quote('everyone deny list,search,delete_child')} c`,
      // its own folders closed, locked and denied to us
      `/bin/chmod +a ${quote('everyone deny delete,list')} ${quote(l.home)}`,
      `/bin/chmod 700 ${quote(l.home)} && /bin/chmod 000 ${quote(l.wt)}`,
      `/usr/bin/chflags uchg ${quote(l.home)}`,
    ].join(' && '),
    'locking',
  )
  removeRun(locked)
  assert.ok(!existsSync(locked))
})
