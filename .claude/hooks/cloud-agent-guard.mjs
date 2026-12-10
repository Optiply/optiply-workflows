#!/usr/bin/env node
// PreToolUse guard for the report-only cloud agent (.claude/agents/cloud-security-checker.md).
// Wired in that agent's frontmatter (with onFailure: block), so it runs only while that agent runs.
//
// No shell parsing: review rounds 1 and 2 showed that every text tool (awk, sed, curl, git, file, sort, …) has a way
// to run programs, write files or read secrets, so a parsed allow-list can't hold. Instead:
//   - Bash: exactly one command, `/usr/local/bin/node <repo>/.claude/tools/cloud-collect.mjs` (absolute paths, compared
//     as a string, no arguments; that node is root's, so nothing of this user's stands in for it), and only while the
//     script's sha256 is the one pinned below: a changed script (by anyone, a review agent included) is not run until
//     its new hash is pinned here in a reviewed PR. The script runs a fixed set of checks as the read-only account
//     ow-cloud-checker and writes the results to OUT (~/.cache/ow-cloud-check, outside the review agents' scratch
//     folders).
//   - Read: a file the script wrote in OUT (OUT a private directory of this user's, the file a plain single-link .json),
//     or a file in docs/, deploy/, .claude/agents/ or AGENTS.md (real path, any letter case: the Mac's disk ignores
//     case), never an env, key or credential file. Grep: one of those files, OUT itself (only while every entry in it
//     is a file Read would allow) or one of those repo folders, never with a glob for hidden files. Glob: the same
//     folders.
// The read-only account is the second layer: the script can't write or read secret values even if it were misused.
//
// Exit 2 blocks the call; stderr is the reason the agent sees. Test: node --test .claude/hooks/cloud-agent-guard.test.mjs

import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = posix.resolve(posix.dirname(fileURLToPath(import.meta.url)), '../..')
export const OUT = `${homedir()}/.cache/ow-cloud-check`
export const NODE = '/usr/local/bin/node'
export const SCRIPT = `${REPO}/.claude/tools/cloud-collect.mjs`
export const COMMAND = `${NODE} ${SCRIPT}`
/** sha256 of the reviewed collection script. Changing the script means pinning its new hash here, in the same PR. */
export const SCRIPT_SHA256 = '819093ee5cc735d7f7a54fbe9a1e43f85a923b6ce2661d712e8e37988a881daf'

/** Repo folders the agent may read (real paths): docs, deploy files, its own agent file and AGENTS.md. */
const REPO_READABLE = ['docs', 'deploy', '.claude/agents', 'AGENTS.md'].map((d) => `${REPO}/${d}`)

/** Names that are never read in the repo folders: env files, keys and credentials. */
const NEVER =
  /(^|\/)\.env|(^|\/)\.ssh(\/|$)|credential|secret|token|\.pem$|\.key$|id_(rsa|ed25519|ecdsa)|\.config\/(gcloud|ow-cloud-check)/i

/** Files the collection script writes: lowercase names ending in .json. */
const OUT_FILE = /^[a-z0-9-]+\.json$/

/** The real path of `p` (symlinks resolved), or null when it doesn't exist or can't be resolved. */
function real(p, cwd) {
  try {
    return realpathSync(posix.resolve(cwd, p))
  } catch {
    return null
  }
}

const inside = (path, dir) => {
  const p = path.toLowerCase()
  const d = dir.toLowerCase()
  return p === d || p.startsWith(`${d}/`)
}

/** Why OUT can't be trusted (not a plain private directory of this user's), or null. */
function outProblem() {
  try {
    const st = lstatSync(OUT)
    if (!st.isDirectory() || st.isSymbolicLink()) return `${OUT} is not a plain directory`
    if (st.uid !== process.getuid()) return `${OUT} is not owned by this user`
    if ((st.mode & 0o077) !== 0) return `${OUT} is open to other users`
    return null
  } catch {
    return `${OUT} doesn't exist (run the collection script first)`
  }
}

/** The sha256 of the script file (a plain, single-link file), or null. */
export function scriptHash() {
  try {
    const st = lstatSync(SCRIPT)
    if (!st.isFile() || st.nlink !== 1) return null
    return createHash('sha256').update(readFileSync(SCRIPT)).digest('hex')
  } catch {
    return null
  }
}

/** Why a Bash command is blocked, or null. */
export function check(command) {
  if (String(command).trim() !== COMMAND)
    return `the only command this agent may run is \`${COMMAND}\` (absolute paths, no arguments, nothing else on the line)`
  if (scriptHash() !== SCRIPT_SHA256)
    return 'the collection script differs from the reviewed one (its sha256 is not the pinned one); report this to the user'
  return null
}

/** Why `r` (a real path in OUT) is not a file the collection script wrote, or null. */
function outFileProblem(r) {
  const st = lstatSync(r)
  if (!st.isFile() || st.nlink !== 1) return 'only plain files with one link in the results folder'
  if (!OUT_FILE.test(posix.basename(r)) || posix.dirname(r).toLowerCase() !== OUT.toLowerCase())
    return 'only the files the collection script writes'
  return null
}

/** Why a Read, Grep or Glob call is blocked, or null. */
export function checkPath(tool, input, cwd = REPO) {
  const target = tool === 'Read' ? input.file_path : (input.path ?? cwd)
  if (typeof target !== 'string' || !target) return `${tool} needs a path`
  // Claude Code trims a path and may read other characters its own way: only plain text is checked.
  for (const value of [target, (tool === 'Glob' ? input.pattern : input.glob) ?? ''])
    if (typeof value !== 'string' || value !== value.trim() || /[\p{Cc}\u00a0\u2028\u2029]/u.test(value))
      return `${tool}: a path or pattern with spaces around it or control characters`
  if (target.startsWith('~')) return 'paths starting with ~ (write them out)'
  if (tool !== 'Read') {
    const pattern = String((tool === 'Glob' ? input.pattern : input.glob) ?? '')
    if (/\.\.|^\/|^~|\{|\.env|(^|\/)\./i.test(pattern))
      return `a ${tool} pattern that leaves the folder, names hidden files or a .env file`
  }

  // The collected results: OUT itself must be a private directory of this user's (compared as written, not through
  // symlinks); a file in it must be a single-link regular file with a name the script writes.
  if (inside(posix.resolve(cwd, target), OUT)) {
    const problem = outProblem()
    if (problem) return problem
    const r = real(target, cwd)
    if (!r || !inside(r, OUT)) return `${tool}: the path doesn't resolve inside ${OUT}`
    if (r.toLowerCase() === OUT.toLowerCase()) {
      if (tool === 'Read') return `Read needs a file in ${OUT}`
      // The whole folder: only while every entry in it is a file Read would allow.
      for (const name of readdirSync(r)) {
        const problem = outFileProblem(`${r}/${name}`)
        if (problem) return `${problem} (${name})`
      }
      return null
    }
    if (tool === 'Glob') return `Glob only on ${OUT} itself`
    return outFileProblem(r)
  }

  const r = real(target, cwd)
  if (!r) return `${tool}: the path doesn't exist or can't be resolved`
  if (!REPO_READABLE.some((d) => inside(r, real(d, '/') ?? d)))
    return `${tool} only in ${OUT}, docs/, deploy/, .claude/agents/ and AGENTS.md (run the collection script first)`
  if (NEVER.test(r)) return 'env, key and credential files'
  return null
}

export function decide(event) {
  const input = event.tool_input ?? {}
  const cwd = typeof event.cwd === 'string' && event.cwd.startsWith('/') ? event.cwd : REPO
  if (event.tool_name === 'Bash') return check(input.command ?? '')
  if (['Read', 'Grep', 'Glob'].includes(event.tool_name)) return checkPath(event.tool_name, input, cwd)
  return `${event.tool_name} is not available to this agent`
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let event
  try {
    event = JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    process.stderr.write('cloud-agent-guard: could not read the hook input, so the call is blocked.\n')
    process.exit(2)
  }
  let reason
  try {
    reason = decide(event)
  } catch (error) {
    reason = `the guard failed (${error.message}), so the call is blocked`
  }
  if (reason) {
    process.stderr.write(
      `Blocked by the cloud-agent guard: ${reason}. This agent is report-only: put what you wanted to check, and ` +
        'why, in your report as a proposal, and leave it to the user.\n',
    )
    process.exit(2)
  }
  process.exit(0)
}
