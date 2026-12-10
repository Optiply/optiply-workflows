// node --test .claude/hooks/cloud-agent-guard.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, linkSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { after, before, test as nodeTest } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inReviewSandbox } from '../tools/review-sandbox.mjs'
import { COMMAND, check, decide, OUT, REPO, SCRIPT_SHA256, scriptHash } from './cloud-agent-guard.mjs'

// Inside the review sandbox (a review agent running these), the test files can't be made (no hard links out of the
// copy, HOME is the run's): the main session and CI run these.
const sandboxed = inReviewSandbox()
const test = sandboxed
  ? (name) =>
      nodeTest(name, { skip: 'inside the review sandbox: the main session and CI run these' }, () => {})
  : nodeTest

// Test files in OUT (the real script replaces OUT on every run; these are removed afterwards).
const made = []
let outMode
before(() => {
  if (sandboxed) return
  mkdirSync(OUT, { recursive: true, mode: 0o700 })
  outMode = statSync(OUT).mode & 0o777
  chmodSync(OUT, 0o700)
  const add = (name, fn) => {
    fn(`${OUT}/${name}`)
    made.push(`${OUT}/${name}`)
  }
  add('guard-test.json', (p) => writeFileSync(p, '[]\n'))
  add('guard-test-link.json', (p) => symlinkSync(`${homedir()}/.zshrc`, p))
  add('guard-test-hard.json', (p) => linkSync(`${REPO}/AGENTS.md`, p))
  add('Guard.Test.TXT', (p) => writeFileSync(p, 'x\n'))
})
after(() => {
  if (sandboxed) return
  for (const p of made) rmSync(p, { force: true })
  chmodSync(OUT, outMode)
})

test('the pinned sha256 is the script as it is now (re-pin it in the same PR when the script changes)', () => {
  assert.equal(scriptHash(), SCRIPT_SHA256)
})

test('Bash: only the collection script, by its absolute path, exactly', () => {
  assert.equal(check(COMMAND), null)
  assert.equal(check(`  ${COMMAND}\n`), null)
  for (const command of [
    'node .claude/tools/cloud-collect.mjs', // relative: would run whatever is in the current folder
    `node ${REPO}/.claude/tools/cloud-collect.mjs`, // node from PATH: the user's own folders come first there
    `${COMMAND} --project=other`,
    `${COMMAND}; gcloud secrets versions access latest --secret=ow-env`,
    `${COMMAND} && cat ~/.config/gcloud/credentials.db`,
    `echo '<<EOF'\n${COMMAND}\nEOF`,
    `${COMMAND} #\ngit push`,
    `/usr/local/bin/node  ${REPO}/.claude/tools/cloud-collect.mjs`,
    "node -e \"require('child_process').execSync('id')\"",
    'gcloud compute firewall-rules list --project=optiply-workflows',
    'cat docs/runbooks/cloud-security.md',
    'awk -f/private/tmp/p.awk',
    "sed -I '' s/a/b/ AGENTS.md",
    "curl -w '%output{/tmp/x}y' https://104-196-197-26.sslip.io/health",
    '',
  ]) {
    assert.notEqual(check(command), null, JSON.stringify(command))
  }
})

test('Read: the results, the baseline and the docs only, with real paths and any letter case', () => {
  const read = (file_path) => decide({ tool_name: 'Read', cwd: REPO, tool_input: { file_path } })
  assert.equal(read(`${OUT}/guard-test.json`), null)
  assert.equal(read(`${REPO}/docs/runbooks/cloud-security.md`), null)
  assert.equal(read('docs/runbooks/deploy.md'), null)
  // The same file in other letter case, where the disk ignores case (the Mac; CI's Linux disk doesn't).
  if (process.platform === 'darwin') assert.equal(read(`${REPO}/DOCS/runbooks/deploy.md`), null)
  assert.equal(read(`${REPO}/AGENTS.md`), null)
  assert.equal(read(`${REPO}/deploy/deploy.sh`), null)
  for (const p of [
    `${OUT}/guard-test-link.json`, // a symlink out of OUT
    `${OUT}/guard-test-hard.json`, // a second link to a file elsewhere
    `${OUT}/Guard.Test.TXT`, // not a name the script writes
    `${OUT}/missing.json`,
    `${REPO}/.env`,
    `${REPO}/.ENV`,
    `${REPO}/docs/../.env`,
    `${REPO}/apps/server/src/config.ts`,
    `${REPO}/.claude/hooks/cloud-agent-guard.mjs`,
    `${homedir()}/.config/gcloud/application_default_credentials.json`,
    `${homedir()}/.config//gcloud/credentials.db`,
    `${homedir()}/.config/ow-cloud-check/application_default_credentials.json`,
    `/USERS/${homedir().split('/').pop()}/.Config/GCloud/credentials.db`,
    '~optiply/.zsh_history',
    '~/.zsh_history',
    `${homedir()}/.zsh_history`,
    '/private/tmp/ow-cloud-check/index.json', // the old location, writable by the review agents
    '/etc/hosts',
    `${REPO}/docs/manuals/images/settings-access-tokens.png`,
    '',
  ]) {
    assert.notEqual(read(p), null, p)
  }
})

test('Read, Grep and Glob: spaces around a path or control characters are refused (Claude Code trims)', () => {
  const doc = `${REPO}/docs/runbooks/cloud-security.md`
  for (const file_path of [` ${doc}`, `${doc} `, `\t${doc}`, `\n${doc}`, `\u00a0${doc}`, ` ${REPO}/.env`])
    assert.match(
      decide({ tool_name: 'Read', cwd: REPO, tool_input: { file_path } }) ?? '',
      /spaces around it or control characters/,
      JSON.stringify(file_path),
    )
  assert.match(grep({ path: ` ${REPO}/docs` }) ?? '', /spaces around it/)
  assert.match(glob({ path: `${REPO}/docs`, pattern: '*.md ' }) ?? '', /spaces around it/)
})

test('Read: OUT must be a private directory', () => {
  chmodSync(OUT, 0o755)
  try {
    const got = decide({ tool_name: 'Read', cwd: REPO, tool_input: { file_path: `${OUT}/guard-test.json` } })
    assert.match(got, /open to other users/)
  } finally {
    chmodSync(OUT, 0o700)
  }
})

const grep = (input) => decide({ tool_name: 'Grep', cwd: REPO, tool_input: { pattern: 'x', ...input } })
const glob = (input) => decide({ tool_name: 'Glob', cwd: REPO, tool_input: input })

test('Grep and Glob: OUT itself or the repo folders, no patterns that leave them', () => {
  // OUT holds a symlink, a hard link and an odd name right now: Grep and Glob over it are refused, Read-able files not.
  assert.match(grep({ path: OUT }), /one link|files the collection script writes/)
  assert.match(glob({ path: OUT, pattern: '*.json' }), /one link|files the collection script writes/)
  assert.equal(grep({ path: `${OUT}/guard-test.json` }), null)
  assert.notEqual(grep({ path: `${OUT}/guard-test-hard.json` }), null)
  assert.notEqual(grep({ path: `${OUT}/guard-test-link.json` }), null)
  assert.notEqual(glob({ path: `${OUT}/guard-test.json`, pattern: '*' }), null)
  assert.equal(grep({ path: `${REPO}/docs`, glob: '*.md' }), null)
  assert.notEqual(grep({ path: `${REPO}/deploy`, glob: '**/.e*' }), null) // hidden files
  assert.notEqual(glob({ path: `${REPO}/docs`, pattern: '.DS_Store' }), null)
  assert.notEqual(grep({}), null) // the repo root holds .env
  assert.notEqual(grep({ path: REPO }), null)
  assert.notEqual(grep({ path: `${homedir()}/.config` }), null)
  assert.notEqual(grep({ path: `${homedir()}/.cache` }), null)
  assert.notEqual(grep({ path: `${REPO}/docs`, glob: '../../.config/**' }), null)
  assert.notEqual(grep({ path: `${REPO}/docs`, glob: '{.env,*}' }), null)
  assert.notEqual(glob({ path: homedir(), pattern: '.config/gcloud/*' }), null)
  assert.notEqual(glob({ path: `${REPO}/docs`, pattern: '/Users/**' }), null)
})

test('Grep and Glob over OUT once only the files the script writes are in it', () => {
  for (const p of made.filter((p) => !p.endsWith('/guard-test.json'))) rmSync(p, { force: true })
  assert.equal(grep({ path: OUT }), null)
  assert.equal(glob({ path: OUT, pattern: '*.json' }), null)
})

test('other tools are refused', () => {
  for (const tool of ['Edit', 'Write', 'WebFetch', 'NotebookEdit'])
    assert.notEqual(decide({ tool_name: tool, tool_input: {} }), null, tool)
})

test('the hook exits 2 with a reason when it blocks, 0 when it allows, 2 on bad input', () => {
  const hook = fileURLToPath(new URL('./cloud-agent-guard.mjs', import.meta.url))
  const run = (command) =>
    spawnSync('node', [hook], {
      input: JSON.stringify({ tool_name: 'Bash', cwd: REPO, tool_input: { command } }),
      encoding: 'utf8',
    })
  const blocked = run('gcloud secrets versions access latest --secret=ow-env')
  assert.equal(blocked.status, 2)
  assert.match(blocked.stderr, /cloud-agent guard/)
  assert.equal(run(COMMAND).status, 0)
  assert.equal(spawnSync('node', [hook], { input: 'not json', encoding: 'utf8' }).status, 2)
})
