#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are shell commands; ${…} in them is shell syntax
// PreToolUse guard for the report-only review agents (.claude/agents/security-auditor.md and bug-hunter.md).
// Wired in each agent's frontmatter, so it runs only while one of those agents runs: the main session is unaffected.
//
// An ALLOW-list: it splits a Bash command into the commands it actually runs (pipes, `;`, `&&`, loops and `if`,
// `$(…)`, backticks, `bash -c '…'`, `xargs …`) and lets a command through only if it is on the list of read-only
// commands below, used in a read-only way (`git diff` yes, `git push` no; `corepack pnpm test` yes, `pnpm db:migrate`
// no). Anything not on the list is blocked, so a missed command fails closed. Writes are allowed only to the scratch
// space (/tmp, /private/tmp, /private/var/folders, $TMPDIR). Secrets (.env files, keys, the Retool exports) can't be
// read, and in the home folder only this repo can be read at all (an allow-list: paths are resolved first, so a parent
// folder, a glob, ~user, ../, // or a symlink can't reach the rest); `cd` only goes into the repo or the scratch space.
// Read, Grep and Glob are checked for the same secrets (a glob that could match a .env name is refused).
//
// The shell is zsh. Shapes it reads differently from this tokenizer are refused rather than modelled (five review
// rounds kept finding new ones): an argument whose value the shell decides ($x, ${x:-…}, $( ), backticks; only echo
// and printf may take one), ${…} holding anything but a plain name, brace expansion, $'…' with octal, \u, \c or NUL,
// nested backticks, unquoted heredocs with ${, $( ), backticks or a line ending in \, `<<` next to (( or $[, and sed
// scripts with [ … ] or anything but p, d, q, = and s.
//
// A guard against mistakes, not a wall: it decides from a command's text what will be read or written, and review
// rounds keep finding spellings that slip past it; code an agent is allowed to run (tests, `node -e`) is not inspected.
// The wall is the OS sandbox (.claude/tools/review-sandbox.mjs): every Bash command this guard allows comes back
// rewritten to run there, as the separate user _owreview and deny-by-default: it reads only its run folder (the review
// copy of the commit under review) and the toolchains, writes only the copy's build output and its own home, and has
// no network but localhost. The rewrite comes with permissionDecision "allow": auto mode won't approve input a hook changed after its
// review, and the agents can't run anything else; the guard and the sandbox are the check. Commands that need the
// network (gh, curl, pnpm audit, git fetch, docker) are refused here with that reason: the main session runs them. No
// sandbox (not macOS) or no prepared review copy: Bash is blocked. Read, Grep and Glob run outside the sandbox (Claude
// Code runs them, as the user), so they may not open anything in the review folder, where sandboxed code writes (a
// link swapped in after this check would be followed), nor search a folder that holds it: the agents read the copy
// through Bash.
// Exit 2 blocks the call; stderr is the reason the agent sees.
//
// Test: node --test .claude/hooks/review-agent-guard.test.mjs

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REVIEW_ROOT, sandboxed } from '../tools/review-sandbox.mjs'

// ---------------------------------------------------------------------------------------------------------------------
// A small shell tokenizer: words with quotes removed, redirections, and the operators between commands.

const OPERATORS = ['&&', '||', ';;', '|&', ';', '|', '&', '\n', '(', ')']

const ANSI_C = {
  n: '\n',
  t: '\t',
  r: '\r',
  a: '\x07',
  b: '\b',
  e: '\x1b',
  f: '\f',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
}

/** Why a `$(…)` body can't be modelled: a heredoc, a line break, or a `#` that starts a comment (outside quotes). */
function subProblem(sub) {
  const unquoted = sub.replace(/'[^']*'|"(\\.|[^"\\])*"/g, '')
  return /<<|\n/.test(sub) || /(^|[\s;&|()])#/.test(unquoted)
    ? '$( ) holding a comment, << or a line break'
    : null
}

/** Why a `${…}` body can't be modelled (zsh flags like ${(e)x}, nested quotes, words, # or < inside), or null. */
function braceProblem(body, closed) {
  if (!closed || /[\s<>;|&()`'"\\{$]/.test(body) || body.slice(1).includes('#'))
    return '${…} holding spaces, quotes, (, #, <, ; or zsh flags (write the value out)'
  return null
}

/** Splits `text` into tokens ({ text, quoted } words, { op }, { redir, dup }) and the `$(…)`/backtick bodies. */
function tokenize(text) {
  const tokens = []
  const subshells = []
  let word = ''
  let quoted = false
  let inWord = false
  let expands = false // the word holds a $variable, ${…}, $( ) or backticks: the shell decides its value
  // Heredocs: an unquoted `<<WORD` (not `<<<`) makes the lines after the current one data, up to WORD.
  // Shapes the guard refuses rather than models (the shell could read them differently): see `problems`.
  let expectDelim = null
  let pending = []
  let escaped = false
  const problems = []
  const literalBodies = [] // [start, end) of each quoted heredoc's body and end line: data, never run
  const push = () => {
    if (inWord) {
      tokens.push({ text: word, quoted, expands })
      if (expectDelim) {
        if (word.includes('$')) problems.push('a heredoc end marker with $ or a backtick')
        pending.push({ delim: word, dash: expectDelim.dash, literal: quoted || escaped })
      }
      expectDelim = null
    }
    word = ''
    quoted = false
    inWord = false
    escaped = false
    expands = false
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\' && text[i + 1] === '\n') {
      i++ // a line continuation: the two lines are one command
      continue
    }
    if (c === '#' && !inWord) {
      // A comment, to the end of the line (a quote in it starts nothing).
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
      continue
    }
    if (c === '\\' && i + 1 < text.length) {
      word += text[++i]
      inWord = true
      escaped = true
      continue
    }
    if (c === '$' && text[i + 1] === "'") {
      // ANSI-C quoting: $'git\x20push'
      let j = i + 2
      while (j < text.length && text[j] !== "'") {
        if (text[j] === '\\' && j + 1 < text.length) {
          const e = text[j + 1]
          if (/[0-7uUc]/.test(e))
            problems.push("$'…' with octal, \\u or \\c escapes (write the characters out)")
          const hex = /^x([0-9a-fA-F]{1,2})/.exec(text.slice(j + 1))
          if (hex) {
            if (Number.parseInt(hex[1], 16) === 0)
              problems.push("$'…' holding a NUL byte (the shell cuts the word there)")
            word += String.fromCharCode(Number.parseInt(hex[1], 16))
            j += 1 + hex[0].length
          } else {
            word += ANSI_C[e] ?? e
            j += 2
          }
          continue
        }
        word += text[j++]
      }
      i = j
      quoted = inWord = true
      continue
    }
    if (c === "'") {
      const end = text.indexOf("'", i + 1)
      word += text.slice(i + 1, end === -1 ? text.length : end)
      i = end === -1 ? text.length : end
      quoted = inWord = true
      continue
    }
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && j + 1 < text.length) {
          if (text[j + 1] !== '\n') word += text[j + 1]
          j += 2
          continue
        }
        if (text[j] === '$' && /[\w@*#?!$=~^{(-]/.test(text[j + 1] ?? '')) expands = true
        if (text[j] === '`') expands = true
        if (text[j] === '$' && text[j + 1] === '{') {
          const end = text.indexOf('}', j + 2)
          const problem = braceProblem(text.slice(j + 2, end === -1 ? text.length : end), end !== -1)
          if (problem) problems.push(problem)
        }
        if (text[j] === '$' && text[j + 1] === '(') {
          const [sub, end] = balanced(text, j + 2)
          const problem = subProblem(sub)
          if (problem) problems.push(problem)
          subshells.push(sub)
          word += `$(${sub})`
          j = end + 1
          continue
        }
        if (text[j] === '`') {
          const end = text.indexOf('`', j + 1)
          const sub = text.slice(j + 1, end === -1 ? text.length : end)
          if (sub.includes('\\')) problems.push('backticks holding a backslash (nested backticks); use $( )')
          subshells.push(sub)
          word += '$()'
          j = end === -1 ? text.length : end + 1
          continue
        }
        word += text[j++]
      }
      i = j
      quoted = inWord = true
      continue
    }
    if ((c === '$' && /[\w@*#?!$=~^{("-]/.test(text[i + 1] ?? '')) || c === '`') expands = true
    if (c === '$' && text[i + 1] === '{') {
      const end = text.indexOf('}', i + 2)
      const problem = braceProblem(text.slice(i + 2, end === -1 ? text.length : end), end !== -1)
      if (problem) problems.push(problem)
      word += text.slice(i, end === -1 ? text.length : end + 1)
      i = end === -1 ? text.length : end
      inWord = true
      continue
    }
    if (c === '$' && text[i + 1] === '(') {
      const [sub, end] = balanced(text, i + 2)
      const problem = subProblem(sub)
      if (problem) problems.push(problem)
      subshells.push(sub)
      word += `$(${sub})`
      inWord = true
      i = end
      continue
    }
    if (c === '`') {
      const end = text.indexOf('`', i + 1)
      const sub = text.slice(i + 1, end === -1 ? text.length : end)
      if (sub.includes('\\')) problems.push('backticks holding a backslash (nested backticks); use $( )')
      subshells.push(sub)
      word += '$()'
      i = end === -1 ? text.length : end
      inWord = true
      continue
    }
    if (c === ' ' || c === '\t') {
      push()
      continue
    }
    // Redirections: [n|&](> >> >| < << <<<)[&n], as a { redir } token; the next word is its target.
    if (c === '>' || c === '<' || (c === '&' && text[i + 1] === '>')) {
      const prefix = inWord && !quoted && /^\d$/.test(word) ? word : ''
      if (prefix) word = ''
      else push()
      inWord = false
      let op = c === '&' ? '&>' : c
      i += op.length
      while (i < text.length && /[<>|]/.test(text[i]) && op.length < 3) op += text[i++]
      // `>&2`, `2>&1`, `<&-`: a copy of a stream, no file. `>&file` (or `>& file`): output to that file, so the next
      // word is a target like `>`'s.
      let dup = false
      if (text[i] === '&') {
        i++
        const copy = /^[ \t]*[\d-]+(?=[\s;&|)<>]|$)/.exec(text.slice(i))
        if (copy) {
          dup = true
          i += copy[0].length
        }
      }
      if (op === '<<') {
        const dash = text[i] === '-'
        if (dash) i++
        expectDelim = { dash }
      }
      tokens.push({ redir: prefix + op, dup })
      i--
      continue
    }
    const op = OPERATORS.find((o) => text.startsWith(o, i))
    if (op) {
      push()
      tokens.push({ op })
      i += op.length - 1
      if (op === '\n' && pending.length) {
        // Skip each heredoc's body, up to and including its delimiter line.
        let pos = i + 1
        let end = i
        for (const { delim, dash, literal } of pending) {
          let found = false
          const body = []
          const bodyStart = pos
          while (pos < text.length) {
            const nl = text.indexOf('\n', pos)
            end = nl === -1 ? text.length : nl
            const line = text.slice(pos, end)
            pos = end + 1
            if ((dash ? line.replace(/^\t+/, '') : line) === delim) {
              found = true
              break
            }
            body.push(line)
          }
          if (!found) problems.push('a heredoc that is never closed')
          if (literal) literalBodies.push([bodyStart, Math.min(end, text.length)])
          if (!literal && body.some((l) => l.includes('${')))
            problems.push(
              "an unquoted heredoc holding ${…} (zsh flags can run commands); quote its marker: <<'EOF'",
            )
          if (!literal && body.some((l) => l.endsWith('\\')))
            problems.push(
              "an unquoted heredoc with a line ending in \\ (the shell joins the lines); quote its marker: <<'EOF'",
            )
          if (!literal && /\$\(|`/.test(body.join('\n')))
            problems.push(
              "an unquoted heredoc whose text runs commands ($( ) or backticks); quote its marker: <<'EOF'",
            )
        }
        pending = []
        i = end - 1 // the loop's i++ lands on the newline after the delimiter line (or the end)
      }
      continue
    }
    if (c === '{') {
      // Up to the closing } (quoted and escaped text skipped, as the shell does); a , or .. inside means expansion.
      let j = i + 1
      let quote = null
      let hit = false
      for (; j < text.length; j++) {
        const d = text[j]
        if (quote) {
          if (d === '\\' && quote === '"') j++
          else if (d === quote) quote = null
        } else if (d === '\\') j++
        else if (d === "'" || d === '"') quote = d
        else if (d === '}' || /[\s;&|<>()]/.test(d)) break
        else if (d === ',' || (d === '.' && text[j + 1] === '.')) hit = true
      }
      if (hit && text[j] === '}') problems.push('brace expansion like {a,b} or {1..3} (write each path out)')
    }
    word += c
    inWord = true
  }
  push()
  if (pending.length || expectDelim) problems.push('a heredoc that is never closed')
  return { tokens, subshells, problems, literalBodies }
}

/** The shapes the guard refuses in `text` and its substitutions. */
function allProblems(text) {
  const { subshells, problems } = tokenize(text)
  return [...problems, ...subshells.flatMap(allProblems)]
}

/** The text up to the `)` that closes a `$(` opened just before `start`, and that `)`'s index. */
function balanced(text, start) {
  let depth = 1
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (c === "'") {
      const end = text.indexOf("'", i + 1)
      i = end === -1 ? text.length : end
    } else if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      i = j
    } else if (c === '#' && /[\s(]/.test(text[i - 1] ?? ' ')) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
    } else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return [text.slice(start, i), i]
  }
  return [text.slice(start), text.length]
}

/** The simple commands in `text`: arrays of tokens. A heredoc's body is skipped (by the tokenizer). */
function commands(text) {
  const { tokens, subshells } = tokenize(text)
  const result = []
  let current = []
  for (const t of tokens) {
    if (t.op) {
      if (current.length) result.push(current)
      current = []
    } else current.push(t)
  }
  if (current.length) result.push(current)
  for (const sub of subshells) result.push(...commands(sub))
  return result
}

// ---------------------------------------------------------------------------------------------------------------------
// Paths.

const HOME = homedir()

/** True when `p` is in the scratch space (after resolving `~`, `$TMPDIR` and `..`), or a harmless device. */
export function isScratch(p) {
  if (p === '-' || /^\/dev\/(null|stdout|stderr)$/.test(p)) return true
  let path = p.replace(/^\$\{?TMPDIR\}?/, '/private/var/folders/tmpdir/').replace(/^~(?=\/|$)/, HOME)
  if (path.includes('$')) return false
  if (!path.startsWith('/')) return false
  path = posix.normalize(path)
  return /^\/(private\/)?(tmp|var\/folders)\//.test(path)
}

const SECRET_PATH = [
  [/(^|\/)\.env(\.(?!example$)[\w.-]+)?$/, 'reading .env files (they hold secrets)'],
  [/\.env[^/]*[*?[]|(^|\/)\.([^./][^/]*)?[*?[]/, 'globs over hidden files (they can include .env)'],
  [/retool_exports/, 'the Retool exports (sensitive)'],
  [/(^|\/)\.ssh(\/|$)|(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/, 'SSH keys'],
  [
    /\.config\/gcloud|application_default_credentials|(^|\/)\.netrc$|(^|\/)\.npmrc$|(^|\/)\.docker\/config\.json$|(^|\/)\.claude\.json$|(^|\/)\.git-credentials$|(^|\/)hosts\.yml$/,
    'credential files',
  ],
  [
    /\.config\/(gh|ow-cloud-check|filezilla)(\/|$)|(^|\/)\.(aws|gnupg|kube|gsutil)(\/|$)|(^|\/)\.boto$|(^|\/)\.claude\.json[^/]*$|(^|\/)\.ow-[^/]*token|client_secret[^/]*\.json$/,
    'credential files',
  ],
  [
    /(^|\/)\.[^/]*_history$|(^|\/)\.(zsh|bash)_sessions(\/|$)|\.claude\/projects(\/|$)/,
    'shell history and session transcripts',
  ],
  [/optiply-workflows-backups|\.cache\/ow-cloud-check(\/|$)/, 'database backups and the cloud check results'],
].map(([pattern, reason]) => [new RegExp(pattern.source, `${pattern.flags}i`), reason]) // any letter case (the Mac's disk)

/**
 * `p` with its symlinks resolved the way the kernel does (`link/..` goes up from the link's target): the longest part
 * of it that exists, then the rest as written.
 */
function real(p) {
  // The data volume's spelling is mapped only after resolving (before, a `..` after it would climb from elsewhere).
  let head = p
  let tail = ''
  for (;;) {
    try {
      const r = dataVolume(realpathSync.native(head))
      return tail ? dataVolume(posix.join(r, tail)) : r
    } catch {
      if (head === '/' || !head.includes('/')) return dataVolume(posix.normalize(p))
      tail = tail ? posix.join(posix.basename(head), tail) : posix.basename(head)
      head = posix.dirname(head)
    }
  }
}

/**
 * `p` without the data volume's own spelling: macOS reaches /Users, /private and the rest of the data volume through
 * /System/Volumes/Data too, and realpath leaves that spelling as it is, so every check would miss it.
 */
function dataVolume(p) {
  return /^\/+system\/+volumes\/+data(\/|$)/i.test(p)
    ? `/${p.replace(/^\/+system\/+volumes\/+data\/*/i, '')}`
    : p
}

/** True when `p` is `root` or under it, ignoring letter case (the Mac's disk does: /users/x is /Users/x). */
const inside = (p, root) => {
  const a = p.toLowerCase()
  const b = root.toLowerCase().replace(/\/$/, '')
  return a === b || a.startsWith(`${b}/`)
}

/** The main checkout's path from a worktree's `.git` file (absolute or relative gitdir), or null. */
function mainCheckout(dir) {
  try {
    const m = /^gitdir: (.+?)\s*$/.exec(readFileSync(`${dir}/.git`, 'utf8'))
    const gitdir = m && posix.resolve(dir, m[1])
    const main = gitdir && /^(.+)\/\.git\/worktrees\/[^/]+$/.exec(gitdir)
    return main ? real(main[1]) : null
  } catch {
    return null
  }
}

/** The checkout this guard belongs to, its main checkout, and every worktree of that main checkout. */
const ROOTS = (() => {
  const repo = real(posix.resolve(posix.dirname(fileURLToPath(import.meta.url)), '../..'))
  const main = mainCheckout(repo) ?? repo
  const roots = new Set([repo, main])
  try {
    for (const name of readdirSync(`${main}/.git/worktrees`)) {
      const gitdir = readFileSync(`${main}/.git/worktrees/${name}/gitdir`, 'utf8').trim()
      if (gitdir) roots.add(real(posix.dirname(posix.resolve(`${main}/.git/worktrees/${name}`, gitdir))))
    }
  } catch {}
  return [...roots]
})()
const REAL_HOME = real(HOME)

/** The directory relative paths resolve against: the session's cwd from the hook input. */
let CWD = process.cwd()
/** This session's folder under ~/.claude/projects (its saved tool outputs may be read), from the hook input. */
let SESSION_DIR = null

/** Folders a `cd` earlier in the same command may have moved to: relative words are checked against these too. */
let CD_TARGETS = []

/** `~`, `..`, `//` and symlinks resolved against `base`; null for a relative word that names nothing (not a path). */
function absolute(arg, base = CWD) {
  let p = arg.replace(/^~(?=\/|$)/, HOME)
  if (!p.startsWith('/')) {
    if (!/[/*?[~]|^\./.test(p) && !existsSync(`${base}/${p}`)) return null
    p = `${base}/${p}`
  }
  return real(p)
}

/** Commands whose arguments are text, never files they read (only the named list applies to them). */
const TEXT_ARGS = new Set(['echo', 'printf', 'tr', 'expr', 'seq', 'date', 'basename', 'dirname', 'test', '['])

/**
 * Why reading `arg` would expose a secret, or null. Named secrets first (anywhere, any letter case); then an
 * ALLOW-list for the home folder: only this repo and its worktrees may be read there, and nothing at or above the home
 * folder (`rg token /Users`, a glob like `/Users/optipl?/x`). Paths are resolved first (`../`, `//`, symlinks, letter
 * case). A guard against mistakes, not a wall: see the header.
 */
function secret(arg, home = true) {
  const named = arg.replace(/^~(?=\/|$)/, HOME)
  for (const [pattern, reason] of SECRET_PATH) if (pattern.test(named)) return reason
  // zsh reads ~+ (the current folder), ~- (the last one), ~1 (the folder stack) and ~name (named folders, users).
  if (/^~(?!\/|$)/.test(arg))
    return '~ followed by something other than / (~+, ~-, ~user: give the absolute path)'
  if (!home) return null
  // A relative path that climbs (`../x`): the folder it climbs from may not be CWD after a `cd` in the same command.
  if (!/^[~/]/.test(arg) && /^\.\.(\/|$)/.test(posix.normalize(arg)))
    return 'relative paths that climb out of the current folder (give the absolute path)'
  const bases = arg.startsWith('/') || arg.startsWith('~') ? [CWD] : [CWD, ...CD_TARGETS]
  for (const base of bases) {
    const why = homeCheck(absolute(arg, base))
    if (why) return why
  }
  return null
}

/** The home allow-list for a resolved path (null: not a path, or allowed). */
function homeCheck(path) {
  if (path === null) return null
  for (const [pattern, reason] of SECRET_PATH) if (pattern.test(path)) return reason
  if (inside(REAL_HOME, path))
    return 'the home folder or a folder above the home folder (it holds credentials)'
  const glob = path.search(/[*?[]/)
  if (glob !== -1 && inside(REAL_HOME, path.slice(0, path.lastIndexOf('/', glob)) || '/'))
    return 'a glob at or above the home folder (it could reach credentials)'
  if (inside(path, REAL_HOME) && !ROOTS.some((root) => inside(path, root)))
    return 'files in the home folder outside the repo (they can hold credentials)'
  return null
}

/** The index of jq's program: the first plain word, past the values of --arg, --argjson, --slurpfile, --rawfile and
 * --indent. */
function jqProgram(rest) {
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]
    if (/^--(arg|argjson|slurpfile|rawfile)$/.test(t)) i += 2
    else if (t === '--indent') i++
    else if (!t.startsWith('-')) return i
  }
  return -1
}

/** Readers with an option that writes, runs a program or prints environments; null when used plainly. */
function riskyReader(head, rest) {
  switch (head) {
    case 'less':
    case 'more':
      return rest.some((t) => /^(-[a-zA-Z]*[oO]|--log-file|--LOG-FILE)/.test(t))
        ? `${head} -o (it writes a file)`
        : null
    case 'file':
      return rest.some((t) => /^-[a-zA-Z]*C/.test(t)) ? 'file -C (it writes a magic file)' : null
    case 'pmset':
      return rest.length && rest[0] === '-g' && rest.every((t) => /^-g$|^[a-z]+$/.test(t))
        ? null
        : 'pmset other than -g (it changes settings)'
    case 'ps': {
      // macOS ps -E, and BSD-style `e` (no dash), print every process's environment; -e is -A (outside legacy mode,
      // which needs COMMAND_MODE, a refused variable).
      const values = /^-[oOpUuGgtMN]$/
      return rest.some(
        (t, i) =>
          (/^-[a-zA-Z]*E/.test(t) || /^[a-zA-Z]*e[a-zA-Z]*$/.test(t)) && !values.test(rest[i - 1] ?? ''),
      )
        ? 'ps with e (it prints environments)'
        : null
    }
    case 'jq': {
      if (rest.some((t) => /^(-[a-zA-Z]*L|--library-path)/.test(t))) return 'jq -L (it loads modules)'
      if (rest.some((t) => /^(-[a-zA-Z]*f|--from-file)/.test(t)))
        return 'jq -f (a program in a file is not checked)'
      // String literals out first: `test("env")` and `{env: .x}` are fine; `env`, `$ENV`, `import` as code are not.
      const program = (rest[jqProgram(rest)] ?? '').replace(/"(\\.|[^"\\])*"/g, '""')
      return /(^|[^.\w$])env\b(?!\s*:)|\$ENV|(^|[^.\w$])(import|include|input_filename)\b(?!\s*:)/.test(
        program,
      )
        ? 'jq reading the environment or modules'
        : null
    }
    default:
      return null
  }
}

/** Why `cd`/`pushd` to `args` is blocked: only into the repo or the scratch space, so relative paths stay there. */
function checkCd(args) {
  const words = args.filter((t) => !t.startsWith('-') || t === '-' || /^-\d+$/.test(t))
  if (words.length > 1) return 'cd with two words (zsh replaces part of the current folder with the second)'
  const target = words[0]
  if (target !== undefined && /^[+-]\d+$/.test(target))
    return 'cd to a folder-stack entry (cd to an absolute path)'
  if (target === undefined || target === '-')
    return 'cd without a folder or back to the last one (cd to an absolute path)'
  const named = secret(target, false)
  if (named) return named
  const bases = target.startsWith('/') || target.startsWith('~') ? [CWD] : [CWD, ...CD_TARGETS]
  const paths = bases.map((base) => absolute(target, base) ?? posix.join(base, target))
  if (!paths.every((path) => ROOTS.some((root) => inside(path, root)) || isScratch(`${path}/`)))
    return 'cd outside the repo and the scratchpad'
  CD_TARGETS.push(...paths)
  return null
}

/** True when `dir` (or a folder under it, outside node_modules/.git/dist) holds a .env file other than .env.example. */
function holdsEnvFile(dir) {
  const start = posix.resolve(CWD, dir.replace(/^~(?=\/|$)/, HOME))
  try {
    if (!statSync(start).isDirectory()) return false
  } catch {
    return false
  }
  const queue = [start]
  let seen = 0
  while (queue.length && seen < 20000) {
    const current = queue.shift()
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      seen++
      if (e.isDirectory()) {
        if (!['node_modules', '.git', 'dist', '.turbo', 'coverage', 'target'].includes(e.name))
          queue.push(`${current}/${e.name}`)
      } else if (/^\.env(\.(?!example$).+)?$/i.test(e.name)) return true
    }
  }
  return seen >= 20000 // too big to tell: treat as holding one
}

const PRODUCTION = /104-196-197-26|104\.196\.197\.26|sslip\.io|workflows\.optiply\.nl/

// ---------------------------------------------------------------------------------------------------------------------
// The allow-list.

/** Read-only commands whose path arguments are only checked for secrets. */
const READERS = new Set([
  'cat',
  'head',
  'tail',
  'wc',
  'ls',
  'file',
  'stat',
  'du',
  'df',
  'pwd',
  'echo',
  'printf',
  'true',
  'false',
  'test',
  '[',
  '[[',
  ']]',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'cut',
  'tr',
  'column',
  'jq',
  'diff',
  'cmp',
  'comm',
  'nl',
  'rev',
  'fold',
  'expand',
  'od',
  'hexdump',
  'strings',
  'sha256sum',
  'shasum',
  'md5',
  'date',
  'whoami',
  'id',
  'uname',
  'which',
  'type',
  'hostname',
  'sleep',
  'seq',
  'expr',
  'bc',
  'cd',
  'pushd',
  'popd',
  'paste',
  'join',
  'look',
  'iconv',
  'less',
  'more',
  'lsof',
  'ps',
  'pgrep',
  'uptime',
  'sw_vers',
  'arch',
  'nproc',
  'getconf',
  'mdls',
  'unset',
  'shift',
  'exit',
  'return',
  'break',
  'continue',
  'wait',
  'read',
  'local',
  'pmset',
])

/** Shell keywords that start or end a compound command: skipped, the command after them is checked. */
const KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'while',
  'until',
  '!',
  '{',
  '}',
  'esac',
])

/** Wrappers whose arguments are another command, and how many leading words they take. */
const WRAPPERS = {
  nohup: () => 0,
  nice: (r) => (r[0] === '-n' ? 2 : r[0]?.startsWith('-') ? 1 : 0),
  timeout: (r) => {
    let i = 0
    while (r[i]?.startsWith('-')) i += r[i] === '-s' || r[i] === '-k' ? 2 : 1
    return i + 1 // the duration
  },
  time: (r) => (r[0] === '-p' ? 1 : 0),
  caffeinate: (r) => {
    let i = 0
    while (r[i]?.startsWith('-')) i += r[i] === '-t' || r[i] === '-w' ? 2 : 1
    return i
  },
  stdbuf: (r) => {
    let i = 0
    while (r[i]?.startsWith('-')) i += /^-[ioe]$/.test(r[i]) ? 2 : 1
    return i
  },
}

const blocked = (what) => `${what} is not on the review agents' list of read-only commands`

/** A sed script made only of addressed p/d/q/= and `s` commands (any delimiter, flags g, p, I, digits; never w or e). */
function sedScriptOk(script) {
  const s = String(script)
  // [ … ] holds its own delimiters for macOS sed (s/[/]/…/ ends elsewhere than it seems), so no bracket expressions.
  if (s.includes('[')) return false
  let i = 0
  const blanks = () => {
    while (s[i] === ' ' || s[i] === '\t') i++
  }
  // Up to and past the next unescaped `d` on the same line; false when there is none.
  const upTo = (d) => {
    while (i < s.length && s[i] !== d) {
      if (s[i] === '\n') return false
      if (s[i] === '\\') i++
      i++
    }
    if (i >= s.length) return false
    i++
    return true
  }
  // An address: a number, $, or /regex/. null when there is none, false when it is malformed.
  const address = () => {
    if (/\d/.test(s[i] ?? '')) {
      while (/\d/.test(s[i] ?? '')) i++
      return true
    }
    if (s[i] === '$') return Boolean(++i)
    if (s[i] === '/') return Boolean(++i) && upTo('/')
    return null
  }
  while (i < s.length) {
    while (/[\s;]/.test(s[i] ?? '')) i++
    if (i >= s.length) break
    const a = address()
    if (a === false) return false
    if (a && s[i] === ',') {
      i++
      if (address() !== true) return false
    }
    blanks()
    if (s[i] === '!') i++
    blanks()
    const c = s[i++]
    if (c === 's') {
      const d = s[i++]
      if (!d || /[\w\s\\]/.test(d) || !upTo(d) || !upTo(d)) return false
      while (/[gpI0-9]/.test(s[i] ?? '')) i++
    } else if (!c || !'pdq='.includes(c)) return false
    blanks()
    if (i < s.length && s[i] !== ';' && s[i] !== '\n') return false
  }
  return true
}

/** Why `tokens` (one simple command) is blocked, or null. */
function checkCommand(tokens) {
  // Redirections: output only to the scratch space; input not from a secret. `2>&1`, `>&2` and heredocs are fine.
  const args = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (!t.redir) {
      args.push(t.text)
      continue
    }
    if (t.dup) continue
    const target = tokens[i + 1]?.redir ? '' : (tokens[++i]?.text ?? '')
    if (/^\d?<<-?$|^\d?<<<$/.test(t.redir)) continue
    if (t.redir.includes('>') && !isScratch(target)) return 'writing files outside the scratchpad'
    if (t.redir.includes('<')) {
      const s = secret(target)
      if (s) return s
    }
  }
  // An argument whose value the shell decides ($x, ${x:-…}, $( ), backticks) can turn into any flag or path
  // (-delete, --output=…, .env), so only echo and printf, which just print, may take one.
  const words = tokens.filter((t) => !t.redir)
  let at = 0
  while (
    at < words.length &&
    (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(words[at].text) || KEYWORDS.has(words[at].text))
  )
    at++
  if (['echo', 'printf'].includes(words[at]?.text)) {
    // Upper-case variables are where tokens live ($GITHUB_TOKEN); loop variables and these few are fine.
    const SAFE = new Set([
      'HOME',
      'PWD',
      'OLDPWD',
      'USER',
      'LOGNAME',
      'TMPDIR',
      'SHELL',
      'LANG',
      'PATH',
      'TERM',
    ])
    for (const t of words.slice(at + 1).filter((w) => w.expands))
      for (const [, name] of t.text.matchAll(/\$\{?[#!=^~+]*([A-Z_][A-Z0-9_]*)/g))
        if (!SAFE.has(name)) return `printing $${name} (upper-case variables can hold secrets)`
  }
  if (!['echo', 'printf'].includes(words[at]?.text) && words.slice(at + 1).some((t) => t.expands))
    return 'arguments holding a $variable, ${…}, $( ) or backticks (run the inner command on its own, then write the value out)'
  return checkWords(args)
}

/**
 * Variables that make git, less, node, Python or the shell run another program or read other files, or that move
 * what the guard trusts: TMPDIR (a `> $TMPDIR/x` write counts as the scratch space), CDPATH (where `cd x` goes),
 * COMMAND_MODE (legacy `ps -e` prints environments).
 */
const RISKY_VARIABLE =
  /^(GIT_\w*|PAGER|MANPAGER|LESS\w*|EDITOR|VISUAL|NODE_OPTIONS|NODE_PATH|RIPGREP_CONFIG_PATH|BASH_ENV|ENV|ZDOTDIR|HOME|PYTHON\w*|CLOUDSDK_\w*|LD_\w*|DYLD_\w*|TMPDIR|TMP|TEMP|CDPATH|cdpath|XDG_\w*|COMMAND_MODE|FPATH|fpath|PS\d|PROMPT_COMMAND)$/

/** Why the assignment `word` (NAME=value) is blocked, or null. */
function checkAssignment(word) {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?\+?=(.*)$/s.exec(word)
  if (!m) return null
  if (RISKY_VARIABLE.test(m[1]))
    return `setting ${m[1]} (it changes what git, less, node or the shell run or read)`
  return m[3] ? secret(m[3]) : null
}

/** Why the command `words` (no redirections) is blocked, or null. */
function checkWords(words) {
  let at = 0
  while (
    at < words.length &&
    (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(words[at]) || KEYWORDS.has(words[at]))
  ) {
    const why = checkAssignment(words[at])
    if (why) return why
    at++
  }
  if (at >= words.length) return null
  const raw = words[at]
  const rest = words.slice(at + 1)

  // Loop headers and the like: `for x in a b`, `select`, `case`, functions.
  if (raw === 'for' || raw === 'select') {
    // The loop variable is set like an assignment (`for GIT_PAGER in id`).
    return rest[0] && RISKY_VARIABLE.test(rest[0]) ? `a loop setting ${rest[0]}` : null
  }
  if (raw === 'in') return null
  if (raw === 'case' || raw === 'function' || raw.endsWith('()'))
    return 'case statements and function definitions'

  if (raw.includes('$')) return 'a command name taken from a variable or a substitution'
  let head = raw
  if (raw.includes('/')) {
    const dir = posix.dirname(raw)
    if (!['/bin', '/usr/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin'].includes(dir)) {
      return 'running a script or program by path'
    }
    head = posix.basename(raw)
  }

  // Wrappers.
  if (head in WRAPPERS) {
    const skip = WRAPPERS[head](rest)
    return skip >= rest.length ? null : checkWords(rest.slice(skip))
  }
  if (head === 'command' || head === 'builtin') {
    if (rest[0] === '-v' || rest[0] === '-V') return null
    return checkWords(rest[0] === '-p' ? rest.slice(1) : rest)
  }
  if (head === 'env') {
    let i = 0
    while (i < rest.length && (rest[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[i]))) {
      // -S splits its string into more words, assignments included: not modelled.
      if (/^(-S|--split-string)/.test(rest[i]) || /^-[a-zA-Z]*S/.test(rest[i]))
        return 'env -S (it splits a string into a command)'
      const why = checkAssignment(rest[i])
      if (why) return why
      i += rest[i] === '-u' || rest[i] === '-C' || rest[i] === '-S' ? 2 : 1
    }
    if (i >= rest.length) return 'printing environment variables (they hold secrets)'
    return checkWords(rest.slice(i))
  }
  if (head === 'xargs') {
    const withValue = new Set([
      '-I',
      '-i',
      '-n',
      '-P',
      '-L',
      '-l',
      '-s',
      '-E',
      '-e',
      '-d',
      '-a',
      '-J',
      '-R',
      '-S',
    ])
    let i = 0
    while (i < rest.length && rest[i].startsWith('-')) i += withValue.has(rest[i]) ? 2 : 1
    return i >= rest.length ? null : checkWords(rest.slice(i))
  }
  if (['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish'].includes(head)) {
    const c = rest.findIndex((t) => /^-[a-z]*c[a-z]*$/.test(t))
    if (c !== -1 && rest[c + 1] !== undefined) return check(rest[c + 1])
    return 'running a shell script or a shell reading commands from input'
  }

  // Secrets in any path-like argument, except search patterns: grep/rg's -e/--regexp values (any spelling: -e X,
  // -eX, -ie X, --regexp=X), or else their first plain word; awk/sed/jq's program. A -f/--file value is a file it reads.
  const skip = new Set()
  if (['grep', 'egrep', 'fgrep', 'rg'].includes(head)) {
    const rg = head === 'rg'
    // Short options that take a value (the rest of the group, or else the next word).
    const takes = rg ? 'efgABCmtTjMdEr' : 'efABCmdD'
    // Long options whose value is the next word: text (skipped) or a file it reads (checked).
    const longText = rg
      ? /^--(after-context|before-context|context|max-count|type|type-not|threads|max-depth|max-columns|replace|encoding|sort|sortr|type-add|color|colors|engine|max-filesize|path-separator|context-separator|field-match-separator|field-context-separator)$/
      : /^--(after-context|before-context|context|max-count|directories|devices|label|color|colour|binary-files)$/
    const longFile = /^--(file|ignore-file)$/
    const checkGlob = (glob) =>
      !glob.startsWith('!') && globMatchesEnv(glob) ? 'rg -g with a glob that could match .env files' : null
    let explicit = false
    let first = -1
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i]
      if (t === '--') {
        if (first === -1 && !explicit) first = i + 1
        break
      }
      if (t === '--regexp') {
        explicit = true
        skip.add(++i)
      } else if (/^--regexp=/.test(t)) {
        explicit = true
        skip.add(i)
      } else if (longFile.test(t)) {
        if (t === '--file') explicit = true
        i++ // the file is checked below like any word
      } else if (/^--file=/.test(t)) explicit = true
      else if (rg && /^--i?glob$/.test(t)) {
        // An include glob overrides rg's skipping of hidden files (`rg -g .env x .`); an exclusion (!…) is fine.
        const why = checkGlob(rest[++i] ?? '')
        if (why) return why
        skip.add(i)
      } else if (rg && /^--i?glob=/.test(t)) {
        const why = checkGlob(t.replace(/^--i?glob=/, ''))
        if (why) return why
        skip.add(i)
      } else if (longText.test(t)) skip.add(++i)
      else if (/^-[^-]/.test(t)) {
        // A short group (-nig .env, -etoken, -A2): the first letter that takes a value takes the rest, or the next word.
        const letters = t.slice(1)
        const j = [...letters].findIndex((c) => takes.includes(c))
        if (j === -1) continue
        const letter = letters[j]
        let value = letters.slice(j + 1).replace(/^=/, '')
        let at = i
        if (!value) {
          at = ++i
          value = rest[at] ?? ''
        }
        if (letter === 'e') {
          explicit = true
          skip.add(at)
        } else if (letter === 'f')
          explicit = true // a file: checked below (attached or not)
        else if (letter === 'g') {
          const why = checkGlob(value)
          if (why) return why
          skip.add(at)
        } else if (at !== i || at === i) skip.add(at) // numbers, types, encodings: text
      } else if (first === -1) first = i
    }
    if (!explicit && first !== -1) skip.add(first)
  } else if (head === 'jq') skip.add(jqProgram(rest))
  else if (['awk', 'sed'].includes(head) && !rest.includes('-e') && !rest.includes('-f'))
    skip.add(rest.findIndex((t) => !t.startsWith('-')))
  // Text values of options, not files: cut's delimiter, git's search strings.
  const textValue = { cut: /^-[dfcb]$/, git: /^(-S|-G|-L|--grep|--author|--committer)$/ }[head]
  if (textValue) for (let i = 0; i < rest.length - 1; i++) if (textValue.test(rest[i])) skip.add(i + 1)
  const home = !TEXT_ARGS.has(head)
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]
    if (skip.has(i)) continue
    if (/^--exclude(-dir)?=/.test(t)) continue // a file it leaves out is not read
    if (head === 'git' && /^--(grep|author|committer)=/.test(t)) continue // patterns, not files
    const value = /^--?[\w-]+=(.+)$/.exec(t)?.[1] ?? t
    const s = secret(value, home)
    if (s) return s
    // A file name attached to a short option (`base64 -i.env`, `grep -nf/x`): every suffix after the letters is
    // checked like a word (except git's -S/-G/-L search strings).
    if (/^-[a-zA-Z0-9]/.test(t) && !(head === 'git' && /^-[SGL]/.test(t)))
      for (let k = 2; k < t.length; k++) {
        const suffix = t.slice(k)
        if (suffix === '/' || /^[a-zA-Z0-9]*$/.test(suffix)) continue
        const a = secret(suffix, home)
        if (a) return a
      }
  }
  if (rest.some((t) => PRODUCTION.test(t)) && head !== 'grep' && head !== 'rg' && head !== 'git')
    return 'production'

  if (head === 'cd' || head === 'pushd') return checkCd(rest)
  const risky = riskyReader(head, rest)
  if (risky) return risky
  if (READERS.has(head)) return null

  switch (head) {
    case 'export':
    case 'set':
    case 'declare':
    case 'typeset':
    case 'alias':
      if (rest.length === 0 || rest.some((t) => t === '-p'))
        return 'printing environment variables (they hold secrets)'
      for (const t of rest) {
        const why = checkAssignment(t) ?? (RISKY_VARIABLE.test(t) ? `exporting ${t}` : null)
        if (why) return why
      }
      return null
    case 'sort':
      for (let i = 0; i < rest.length; i++) {
        const out = rest[i] === '-o' ? rest[i + 1] : /^(-o|--output=)(.+)$/.exec(rest[i])?.[2]
        if (out !== undefined && !isScratch(out)) return 'writing files outside the scratchpad'
      }
      return null
    case 'tee':
      return rest.filter((t) => !t.startsWith('-')).every(isScratch)
        ? null
        : 'writing files outside the scratchpad'
    case 'grep':
    case 'egrep':
    case 'fgrep': {
      const recursive = rest.some(
        (t) => /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(t) || t === '--recursive' || t === '--dereference-recursive',
      )
      if (!recursive || rest.some((t) => /^--exclude=['"]?\.env/.test(t))) return null
      const plain = rest.filter((t) => !t.startsWith('-'))
      const targets = rest.includes('-e') || rest.includes('-f') ? plain : plain.slice(1)
      return (targets.length ? targets : ['.']).some(holdsEnvFile)
        ? "a recursive grep over a folder with a .env file (add --exclude='.env*', or use git grep -n, which reads only tracked files)"
        : null
    }
    case 'uniq': {
      // uniq IN OUT writes OUT; -f N and -s N take a number.
      const files = rest.filter((t, i) => !t.startsWith('-') && !/^-[fs]$/.test(rest[i - 1] ?? ''))
      return files.length <= 1 ? null : 'uniq with an output file'
    }
    case 'xxd': {
      // xxd IN OUT writes OUT; -r turns a dump back into bytes (to write a file).
      const values = /^-(c|cols|g|groupsize|l|len|s|seek|o|offset|n|name)$/
      const files = rest.filter((t, i) => !t.startsWith('-') && !values.test(rest[i - 1] ?? ''))
      return rest.some((t) => /^-(r|revert)$/.test(t)) || files.length > 1 ? 'xxd writing a file' : null
    }
    case 'base64':
    case 'tree':
      return rest.some((t) => /^(-o|--output)(=|$)|^-[a-zA-Z]*o/.test(t))
        ? `${head} -o (it writes a file)`
        : null
    case 'rg':
      if (rest.some((t) => /^--pre(=|$)/.test(t))) return 'rg --pre (it runs a program on every file)'
      // A type's globs override rg's skipping of hidden files, like -g (`--type-add 'z:.env' -tz`).
      if (rest.some((t) => /^--type-add(=|$)/.test(t))) return 'rg --type-add (a type can match .env files)'
      return rest.some((t) => /^(-u+|--hidden|--no-ignore.*|-\w*u\w*|--unrestricted)$/.test(t) || t === '-.')
        ? 'rg over hidden or ignored files (they include .env)'
        : null
    case 'find':
      return rest.some((t) => /^-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(t))
        ? 'find with -delete or -exec'
        : null
    case 'sed': {
      // Printing only: flags -n -E -r and -e SCRIPT (also -ne SCRIPT), scripts of p/d/q/= and s commands (no w, r, e,
      // no script files). macOS sed stops reading options at the first word that isn't one, so a word that looks like
      // an option after the script or a file name is refused: GNU sed would read it as an option, macOS as a file.
      const scripts = []
      let i = 0
      for (; i < rest.length; i++) {
        const t = rest[i]
        if (t === '--') {
          i++
          break
        }
        if (!t.startsWith('-') || t === '-') break
        if (/^-[nEr]*e$/.test(t)) scripts.push(rest[++i] ?? '')
        else if (!/^-[nEr]+$|^--(quiet|silent|regexp-extended)$/.test(t))
          return 'sed flags other than -n, -E, -r and -e (no in-place edits, no script files)'
      }
      if (!scripts.length && i < rest.length) scripts.push(rest[i++])
      if (rest.slice(i).some((t) => t.startsWith('-') && t !== '-'))
        return 'sed options after the script or a file name (put every option first)'
      if (!scripts.length || !scripts.every(sedScriptOk))
        return 'sed scripts other than printing (p, d, q, =) and s commands without w or e'
      return null
    }
    case 'awk':
    case 'gawk':
      return rest.some((t) => /system|getline|>|\||^-f|ARGV|ARGC|ENVIRON/.test(t))
        ? 'awk programs that write files or run commands'
        : null
    case 'git':
      return checkGit(rest)
    case 'gh':
      return checkGh(rest)
    case 'docker':
      return checkDocker(rest)
    case 'curl':
      return checkCurl(rest)
    case 'corepack':
      return checkCorepack(rest)
    case 'pnpm':
    case 'npm':
      return checkPnpm(rest)
    case 'node':
    case 'tsx':
    case 'python':
    case 'python3':
      return checkRuntime(head, rest)
    case 'rm':
    case 'rmdir':
    case 'unlink':
    case 'mv':
    case 'touch':
    case 'mkdir': {
      const targets = rest.filter((t) => !t.startsWith('-'))
      return targets.length && targets.every(isScratch) ? null : 'changing files outside the scratchpad'
    }
    case 'cp': {
      const targets = rest.filter((t) => !t.startsWith('-'))
      return targets.length >= 2 && isScratch(targets.at(-1)) ? null : 'writing files outside the scratchpad'
    }
    default:
      return blocked(head)
  }
}

const GIT_READS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'grep',
  'rev-parse',
  'ls-files',
  'ls-tree',
  'cat-file',
  'merge-base',
  'describe',
  'shortlog',
  'rev-list',
  'for-each-ref',
  'name-rev',
  'check-ignore',
  'count-objects',
  'whatchanged',
  'show-ref',
  'help',
  'version',
  'range-diff',
  'cherry',
  'diff-tree',
  'diff-index',
  'diff-files',
  'verify-commit',
])

function checkGit(rest) {
  let i = 0
  while (i < rest.length && rest[i].startsWith('-')) {
    if (rest[i] === '-c' || rest[i].startsWith('--config-env') || rest[i] === '--exec-path')
      return 'git -c (it can define aliases that write)'
    i += ['-C', '--git-dir', '--work-tree', '--namespace'].includes(rest[i]) ? 2 : 1
  }
  const sub = rest[i]
  const after = rest.slice(i + 1)
  if (sub === undefined || sub === '--version') return null
  if (after.some((t) => /^--output(=|$)|^-o$/.test(t)) && sub !== 'grep')
    return 'git writing its output to a file'
  if (sub === 'grep' && after.some((t) => /^(-[^-]*O|--open-files-in-pager)/.test(t)))
    return 'git grep -O (it runs a program)'
  if (GIT_READS.has(sub)) return null
  switch (sub) {
    case 'branch': {
      const writes =
        /^(-[dDmMcCfu]+|--delete|--move|--copy|--force|--set-upstream-to.*|--unset-upstream|--edit-description|--track|--no-track)$/
      if (after.some((t) => writes.test(t))) return 'changing git branches'
      const listing = after.some((t) =>
        /^(-[arlv]+|--list|--all|--remotes|--contains|--no-contains|--merged|--no-merged|--points-at|--show-current)/.test(
          t,
        ),
      )
      return !listing && after.some((t) => !t.startsWith('-')) ? 'creating a git branch' : null
    }
    case 'config': {
      const values = after.filter((t) => !t.startsWith('-'))
      const changes = after.some((t) =>
        /^(--unset|--unset-all|--add|--replace-all|--edit|-e|--rename-section|--remove-section)$/.test(t),
      )
      return changes || values.length > 1 ? 'git config (it changes the repository)' : null
    }
    case 'fetch':
      return after.some((t) => t.includes(':') && !/^[a-z+]+:\/\//.test(t) && !t.startsWith('git@')) ||
        after.includes('--upload-pack')
        ? 'git fetch into a local branch'
        : null
    case 'remote':
      return after.length === 0 || ['-v', '--verbose', 'show', 'get-url'].includes(after[0])
        ? null
        : 'git remote (it changes remotes)'
    case 'stash':
    case 'worktree':
      return ['list', 'show'].includes(after[0]) ? null : `git ${sub} (it changes the working tree)`
    case 'reflog':
      return ['expire', 'delete'].includes(after[0]) ? 'git reflog (it changes the reflog)' : null
    default:
      return `git ${sub} (it changes the repository)`
  }
}

const GH_READS = {
  pr: ['view', 'diff', 'list', 'checks', 'status'],
  issue: ['view', 'list', 'status'],
  run: ['view', 'list', 'watch'],
  workflow: ['view', 'list'],
  repo: ['view'],
  release: ['view', 'list'],
  search: null,
  auth: ['status'],
  label: ['list'],
  cache: ['list'],
}

function checkGh(rest) {
  const plain = rest.filter((t) => !t.startsWith('-'))
  const [group, action] = plain
  if (rest[0] === '--version' || group === 'version') return null
  if (group === 'api') {
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i]
      if (/^graphql$/.test(t)) return 'the GitHub GraphQL API (it can write)'
      if (t.startsWith('--')) {
        const [name, inline] = t.split(/=(.*)/s)
        if (/^--(field|raw-field|input)$/.test(name))
          return 'GitHub API writes (a request with fields is a POST)'
        if (name === '--method' && (inline ?? rest[i + 1] ?? '').toUpperCase() !== 'GET')
          return 'GitHub API writes'
        continue
      }
      if (!/^-[A-Za-z]/.test(t)) continue
      // A short-flag group as pflag reads it (-iXDELETE, -ftitle=x): a flag that takes a value ends the group, and
      // the rest of the word (after an optional =) or the next word is its value.
      const letters = t.slice(1)
      for (let j = 0; j < letters.length; j++) {
        const c = letters[j]
        if (c === 'f' || c === 'F') return 'GitHub API writes (a request with fields is a POST)'
        if (c === 'X') {
          const value = letters.slice(j + 1).replace(/^=/, '') || rest[i + 1] || ''
          if (value.toUpperCase() !== 'GET') return 'GitHub API writes'
          break
        }
        if ('Hpqt'.includes(c)) break // header, preview, jq, template: the rest is the value
      }
    }
    return null
  }
  if (group === 'auth' && rest.some((t) => /^--show-token(=|$)|^-[a-zA-Z]*t/.test(t)))
    return 'gh auth status --show-token (it prints the GitHub token)'
  if (!(group in GH_READS))
    return `gh ${group ?? ''} (only reading PRs, issues, runs and the API is allowed)`.trim()
  const reads = GH_READS[group]
  return reads === null || reads.includes(action)
    ? null
    : `gh ${group} ${action ?? ''} (a GitHub write)`.trim()
}

function checkDocker(all) {
  // Global flags come before the command; their values must not pass for it (`docker -l info run …`). Only these
  // two are allowed: --host, --context and --config would point docker at another daemon or at plugins.
  let at = 0
  while (at < all.length && all[at].startsWith('-')) {
    const t = all[at]
    // Only alone: docker reads -v/--version as a flag and still runs a command after it (`docker -v compose down -v`).
    if (t === '--version' || t === '-v')
      return all.length === 1 ? null : `docker ${t} followed by more (docker runs the rest)`
    if (/^(-D|--debug)$/.test(t)) at++
    else if (/^(-l|--log-level)$/.test(t)) at += 2
    else if (/^--log-level=/.test(t)) at++
    else return `docker ${t} (only --debug and --log-level may come before the command)`
  }
  const rest = all.slice(at)
  const plain = rest.filter((t) => !t.startsWith('-'))
  // Not inspect or logs: a container's inspect shows its environment (the stack's .env values), its logs may too.
  const reads = ['ps', 'images', 'info', 'version', 'stats', 'top', 'port', 'history']
  if (reads.includes(plain[0])) return null
  const groups = {
    image: ['ls', 'inspect', 'history'],
    container: ['ls', 'top', 'port'],
    volume: ['ls', 'inspect'],
    network: ['ls', 'inspect'],
    system: ['df', 'info'],
    buildx: ['ls'],
  }
  if (plain[0] in groups && groups[plain[0]].includes(plain[1])) return null
  if (plain[0] === 'compose') return 'docker compose (the local stack on localhost:3000 is shared)'
  return `docker ${plain.slice(0, 2).join(' ')} (it changes containers, images or volumes)`
}

function checkCurl(rest) {
  // Every option must be a read-only one; short options may be combined (-sSL, -sm 5, -sX PUT).
  const noValue = new Set('sSLIifvkgG#q'.split(''))
  const withValue = new Set('HmwoAeXr'.split(''))
  const longNoValue =
    /^--(silent|show-error|location|head|include|fail|fail-with-body|verbose|insecure|compressed|globoff|get|no-progress-meter|http1\.1|http2|ipv4|ipv6|no-buffer|raw|path-as-is)$/
  const longWithValue =
    /^--(header|max-time|connect-timeout|write-out|output|user-agent|referer|request|retry|retry-delay|range|max-filesize|limit-rate|resolve|proto|url)$/
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]
    if (!t.startsWith('-') || t === '-') {
      // A URL: http(s) only (file:, dict:, gopher: … read local files or other services).
      if (t !== '-' && !/^https?:\/\//i.test(t))
        return `curl to ${JSON.stringify(t.slice(0, 60))} (only http:// and https:// URLs: write the scheme out)`
      continue
    }
    let opt
    let value
    if (t.startsWith('--')) {
      const [name, inline] = t.split(/=(.*)/s)
      if (longNoValue.test(name)) continue
      if (!longWithValue.test(name)) return `curl ${name} (only read-only curl options are allowed)`
      opt = name
      value = inline ?? rest[++i]
    } else {
      const letters = t.slice(1)
      let j = 0
      while (j < letters.length && noValue.has(letters[j])) j++
      if (j === letters.length) continue
      if (!withValue.has(letters[j])) return `curl -${letters[j]} (only read-only curl options are allowed)`
      opt = `-${letters[j]}`
      value = letters.slice(j + 1) || rest[++i]
    }
    if (opt === '--url' && !/^https?:\/\//i.test(value ?? '')) return 'curl --url other than http(s)'
    if ((opt === '-X' || opt === '--request') && !/^(GET|HEAD)$/i.test(value ?? ''))
      return 'HTTP write requests'
    if ((opt === '-w' || opt === '--write-out') && /^@|%output|%\{?output/i.test(value ?? ''))
      return 'curl --write-out reading a file (@) or writing one (%output)'
    if (/^(-H|--header|-A|--user-agent|-e|--referer)$/.test(opt) && /^@/.test(value ?? ''))
      return `curl ${opt} @file (it sends a file's contents)`
    if ((opt === '-o' || opt === '--output') && !isScratch(value ?? ''))
      return 'downloading files outside the scratchpad'
  }
  return null
}

function checkCorepack(rest) {
  const plain = rest.filter((t) => !t.startsWith('-'))
  if (rest[0] === '--version' || rest[0] === '-v') return null
  if (plain[0] === 'enable') {
    const i = rest.indexOf('--install-directory')
    const dir =
      i === -1
        ? /^--install-directory=(.+)$/.exec(rest.find((t) => t.startsWith('--install-directory=')) ?? '')?.[1]
        : rest[i + 1]
    return dir && isScratch(`${dir.replace(/\/?$/, '/')}`) ? null : 'corepack enable outside the scratchpad'
  }
  if (plain[0] === 'pnpm' || plain[0] === 'npm') return checkPnpm(rest.slice(rest.indexOf(plain[0]) + 1))
  return `corepack ${plain[0] ?? '(no command)'} (only \`corepack pnpm …\` and a scratchpad shim are allowed)`
}

/** Scripts the agents may run: the checks, and builds (they write only dist/ and .turbo/). */
const SCRIPTS = new Set(['typecheck', 'test', 'lint', 'build', 'bench', 'bench:webhooks', 'e2e'])
const TURBO_TASKS = new Set(['test', 'typecheck', 'build', 'lint'])

function checkPnpm(rest) {
  const withValue = new Set([
    '--filter',
    '-F',
    '-C',
    '--dir',
    '--workspace',
    '--prefix',
    '--reporter',
    '--loglevel',
  ])
  let i = 0
  while (i < rest.length && rest[i].startsWith('-')) {
    if (rest[i] === '-v' || rest[i] === '--version') return null
    i += withValue.has(rest[i]) ? 2 : 1
  }
  let sub = rest[i]
  let args = rest.slice(i + 1)
  if (sub === 'run' || sub === 'run-script') {
    sub = args[0]
    args = args.slice(1)
  }
  if (sub === undefined) return null
  if (SCRIPTS.has(sub)) return null
  switch (sub) {
    case 'biome':
      return checkBiome(args)
    case 'turbo':
      return checkTurbo(args)
    case 'exec':
      return checkExec(args)
    case 'audit':
      return args.some((t) => /^--fix/.test(t)) ? 'pnpm audit --fix (it changes package.json)' : null
    case 'why':
    case 'ls':
    case 'list':
    case 'll':
    case 'outdated':
    case 'licenses':
    case 'view':
    case 'info':
    case 'explain':
    case 'root':
    case 'bin':
      return null
    default:
      return `pnpm ${sub} (only the checks, builds, audit and why are allowed)`
  }
}

function checkBiome(args) {
  if (args.some((t) => /^--(write|fix|apply|apply-unsafe|unsafe|staged|changed)$/.test(t)))
    return 'formatting that rewrites files'
  const sub = args.find((t) => !t.startsWith('-'))
  return sub === undefined || ['ci', 'check', 'lint', 'format', 'version', 'explain', 'rage'].includes(sub)
    ? null
    : `biome ${sub} (only ci, check, lint and format without --write are allowed)`
}

function checkTurbo(args) {
  const plain = []
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('-')) {
      if (
        /^--(filter|concurrency|output-logs|log-order|cache|cache-dir|graph|summarize|env-mode|ui|log-prefix|affected)$/.test(
          args[i],
        ) &&
        !args[i].includes('=')
      ) {
        if (
          /^--(filter|concurrency|output-logs|log-order|cache|cache-dir|env-mode|ui|log-prefix)$/.test(
            args[i],
          )
        )
          i++
      }
      if (/^--graph/.test(args[i])) return 'turbo --graph (it writes a file)'
      continue
    }
    plain.push(args[i])
  }
  const tasks = plain[0] === 'run' ? plain.slice(1) : plain
  if (tasks.length === 0) return 'turbo without a task'
  const bad = tasks.find((t) => !TURBO_TASKS.has(t))
  return bad ? `turbo ${bad} (only test, typecheck, build and lint are allowed)` : null
}

function checkExec(args) {
  const tool = args.find((t) => !t.startsWith('-'))
  const rest = args.slice(args.indexOf(tool) + 1)
  switch (tool) {
    case 'vitest':
    case 'tsc':
      return rest.some((t) => /^(-u|--update|--outFile|--outDir|-b|--build)$/.test(t))
        ? `${tool} with options that write files`
        : null
    case 'biome':
      return checkBiome(rest)
    case 'turbo':
      return checkTurbo(rest)
    case 'playwright':
      return rest[0] === 'test' && !rest.some((t) => /^--update-snapshots|^-u$/.test(t))
        ? null
        : 'playwright other than `test`'
    default:
      return `pnpm exec ${tool ?? ''} (only vitest, tsc, biome, turbo and playwright test are allowed)`.trim()
  }
}

function checkRuntime(head, rest) {
  if (rest.length === 0) return `${head} reading code from its input`
  // Only alone: `node script.js -v` runs the script (the flag goes to it).
  if (rest.length === 1 && /^(-v|--version|-V)$/.test(rest[0])) return null
  if (head === 'node' && rest[0] === '--test') return null
  // Code given inline or a script in the scratchpad: allowed (not inspected; see the header).
  const flag = rest.find((t) => t.startsWith('-'))
  if (['-e', '-p', '--eval', '--print', '-c'].includes(flag)) return null
  const script = rest.find((t) => !t.startsWith('-'))
  return script && isScratch(script) ? null : `${head} running a file outside the scratchpad`
}

// ---------------------------------------------------------------------------------------------------------------------

/** Why a Bash command is blocked, or null. */
let depth = 0
export function check(command) {
  if (depth === 0) CD_TARGETS = []
  depth++
  try {
    return checkOne(command)
  } finally {
    depth--
  }
}

function checkOne(command) {
  if (command.length > 16384) return 'commands over 16 KB'
  if (command.includes('\0')) return 'a NUL byte (the shell cuts words there)'
  // `(( a << 2 ))` and `$[ a << 2 ]` shift bits; the tokenizer would take `<<` for a heredoc. Quoted heredoc bodies are
  // data, so they don't count (scripts written to the scratchpad often hold `((`).
  const { literalBodies } = tokenize(command)
  let code = ''
  let last = 0
  for (const [from, to] of literalBodies) {
    code += command.slice(last, from)
    last = to
  }
  code += command.slice(last)
  if (/\(\(|\$\[/.test(code) && code.includes('<<')) return '<< next to (( or $[ (arithmetic or a heredoc?)'
  const problem = allProblems(command)[0]
  if (problem) return problem
  for (const tokens of commands(command)) {
    const reason = checkCommand(tokens)
    if (reason) return reason
  }
  return null
}

/** A regex for one glob segment: * and ? within the segment, [ ], { , }; null when it can't be read. */
function segmentRegex(seg) {
  let re = ''
  let depth = 0
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '[') {
      const end = seg.indexOf(']', i + 2)
      if (end === -1) return null
      re += `[${seg
        .slice(i + 1, end)
        .replace(/^!/, '^')
        .replace(/\\/g, '\\\\')}]`
      i = end
    } else if (c === '{') {
      re += '(?:'
      depth++
    } else if (c === '}' && depth) {
      re += ')'
      depth--
    } else if (c === ',' && depth) re += '|'
    else if (c === '\\') re += (seg[++i] ?? '').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    else re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  }
  if (depth) return null
  try {
    return new RegExp(`^${re}$`, 'i')
  } catch {
    return null
  }
}

/** True when the last segment of `glob` could match a .env file name (or can't be read). */
function globMatchesEnv(glob) {
  const re = segmentRegex(String(glob).split('/').pop())
  return !re || ['.env', '.env.local', '.env.production', '.env.test', '.ENV'].some((name) => re.test(name))
}

/**
 * True when `value` is one of this session's saved tool outputs (Claude Code stores large outputs there and tells the
 * agent to Read them): an exact plain file, for the Read tool only. The folder also holds the main session's outputs,
 * so no listing, search or glob.
 */
function savedOutput(value) {
  if (!SESSION_DIR || !value.startsWith('/') || /[*?[]/.test(value)) return false
  const path = absolute(value)
  if (!path || posix.dirname(path).toLowerCase() !== `${SESSION_DIR}/tool-results`.toLowerCase()) return false
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Read, Grep and Glob: no secrets. */
export function checkPath(tool, input) {
  const values =
    tool === 'Read' ? [input.file_path] : [input.path, tool === 'Glob' ? input.pattern : input.glob]
  for (const value of values) {
    if (!value) continue
    if (tool === 'Read') {
      if (savedOutput(value)) continue
      const s = secret(value)
      if (s) return s
      continue
    }
    // The path and file glob, like Read's path (the search pattern itself may name .env). A glob also must not be able
    // to match a .env file: ripgrep's -g overrides its skipping of hidden files.
    const s = secret(value)
    if (s) return s
    if (value !== input.path && globMatchesEnv(value)) return 'a glob that could match .env files'
  }
  return null
}

export function decide(event) {
  const input = event.tool_input ?? {}
  if (typeof event.cwd === 'string' && event.cwd.startsWith('/')) CWD = event.cwd
  CD_TARGETS = []
  // The session's folder: …/<project>/<session>.jsonl, or …/<project>/<session>/subagents/agent-….jsonl for an agent.
  const transcript = typeof event.transcript_path === 'string' ? event.transcript_path : ''
  const m = /^(\/.+\/\.claude\/projects\/[^/]+\/[^/]+?)(\.jsonl|\/subagents\/[^/]+\.jsonl)$/.exec(transcript)
  SESSION_DIR = m && !m[1].includes('/../') ? real(m[1]) : null
  if (event.tool_name === 'Bash') {
    const command = String(input.command ?? '')
    return check(command) ?? needsNetwork(command)
  }
  if (['Read', 'Grep', 'Glob'].includes(event.tool_name))
    return (
      oddPath(event.tool_name, input) ??
      reviewFolder(event.tool_name, input) ??
      checkPath(event.tool_name, input)
    )
  return null
}

/**
 * Read, Grep and Glob take plain paths only, as the checks place a path by its text: no `..` (after a spelling the
 * checks map, such as /System/Volumes/Data/.., it climbs from somewhere else than the text says), no hidden top
 * folder (/.vol, /.nofollow, /.resolve and the like: the kernel's own ways in, which realpath doesn't map back) and
 * no other volume's path (/System/Volumes/…, the data volume's own spelling included).
 */
function oddPath(tool, input) {
  for (const value of [input.file_path, input.path, tool === 'Glob' ? input.pattern : input.glob]) {
    if (typeof value !== 'string' || !value) continue
    if (value.split('/').includes('..')) return `${tool} with .. in its path (${value}): use the plain path`
    const p = posix.normalize(value.replace(/^~(?=\/|$)/, HOME))
    if (/^\/+\./.test(p)) return `${tool} on a hidden top folder's path (${value}): use the plain path`
    if (/^\/+system\/+volumes(\/|$)/i.test(p))
      return `${tool} on another volume's path (${value}): use the plain path`
  }
  return null
}

/** The review folder, both spellings (/tmp is /private/tmp). */
const REVIEW_ROOTS = [REVIEW_ROOT, REVIEW_ROOT.replace(/^\/private/, '')]

/**
 * Read, Grep and Glob may not open the review folder (sandboxed code writes there; links would be followed), and Grep
 * and Glob may not search a folder that holds it (they recurse). A glob counts from its fixed start (before the first
 * wildcard), resolved against the path it searches.
 */
function reviewFolder(tool, input) {
  const reason = `${tool} in the review folder (sandboxed code writes there): read the copy with Bash (cat -n, sed -n, git grep -n, git show)`
  const reaches = (p, recursive) =>
    p &&
    REVIEW_ROOTS.some((root) => inside(p, root) || (recursive && inside(root, p.replace(/\/+$/, '') || '/')))
  if (tool === 'Read') return reaches(absolute(String(input.file_path ?? '')), false) ? reason : null
  const base = typeof input.path === 'string' && input.path ? absolute(input.path) : CWD
  if (reaches(base ?? posix.resolve(CWD, String(input.path)), true)) return reason
  const pattern = tool === 'Glob' ? input.pattern : input.glob
  if (typeof pattern === 'string' && pattern) {
    // A brace group can hold a path of its own ({../../x,y}/**): one with a / or .. in it is refused.
    if (/\{[^}]*(\/|\.\.)/.test(pattern))
      return `${tool} with a path in a {…} group (it could reach the review folder): name the folder in path`
    // The fixed start of the glob: the folders before the first wildcard (or brace).
    const fixed = pattern.split('/').slice(
      0,
      pattern.split('/').findIndex((part) => /[*?[{]/.test(part)),
    )
    const start = fixed.length ? fixed.join('/') || '/' : '.'
    const p =
      absolute(/^[/~]/.test(start) ? start : posix.join(base ?? CWD, start)) ??
      posix.resolve(base ?? CWD, start)
    if (reaches(p, true)) return reason
  }
  return null
}

/** Programs and subcommands that need the network or Docker's socket, which the sandbox doesn't have. */
const NETWORK_PROGRAMS = new Set(['gh', 'curl', 'wget', 'docker', 'ssh', 'scp', 'nc', 'telnet'])
const NETWORK_GIT = new Set(['fetch', 'pull', 'push', 'ls-remote', 'clone'])
const NETWORK_GIT_SUB = {
  remote: ['update', 'show', 'prune'],
  submodule: ['update', 'sync', 'add', 'foreach'],
}
const NETWORK_PNPM = new Set([
  'audit',
  'outdated',
  'view',
  'info',
  'fetch',
  'dlx',
  'add',
  'install',
  'i',
  'update',
  'up',
])
/** Options that take the next word as their value (so it isn't the subcommand). */
const VALUE_OPTIONS = {
  git: new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']),
  pnpm: new Set(['--filter', '-F', '-C', '--dir', '--workspace', '--prefix', '--reporter', '--loglevel']),
}

/** The words after `at` that aren't options or option values. */
function plainWords(words, at, valueOptions) {
  const out = []
  for (let i = at; i < words.length; i++) {
    if (valueOptions.has(words[i])) i++
    else if (!words[i].startsWith('-')) out.push(words[i])
  }
  return out
}

/** Why `command` can't work in the sandbox (it needs the network), or null. */
export function needsNetwork(command) {
  const reason = (what) =>
    `${what} needs the network, and the sandbox has none: ask for its output in your report (the main session runs it)`
  for (const tokens of commands(command)) {
    const words = tokens.filter((t) => !t.redir).map((t) => t.text)
    let i = 0
    // Assignments, keywords, wrappers and their options or durations come before the program.
    while (
      i < words.length &&
      (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(words[i]) ||
        KEYWORDS.has(words[i]) ||
        ['env', 'builtin', 'xargs', 'corepack'].includes(words[i]) ||
        (words[i] === 'command' && !/^-[vV]$/.test(words[i + 1] ?? '')) ||
        words[i] in WRAPPERS ||
        (i > 0 && /^(-|\d)/.test(words[i])))
    )
      i++
    if (words[i] === 'command') continue // command -v x: a lookup
    const head = posix.basename(words[i] ?? '')
    if (NETWORK_PROGRAMS.has(head)) return reason(head)
    if (head === 'git') {
      const [sub, action] = plainWords(words, i + 1, VALUE_OPTIONS.git)
      if (NETWORK_GIT.has(sub) || NETWORK_GIT_SUB[sub]?.includes(action)) return reason(`git ${sub}`)
    }
    if (head === 'pnpm' || head === 'npm') {
      const [sub] = plainWords(words, i + 1, VALUE_OPTIONS.pnpm)
      if (NETWORK_PNPM.has(sub)) return reason(`${head} ${sub}`)
    }
  }
  return null
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let event
  try {
    event = JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    process.stderr.write('review-agent-guard: could not read the hook input, so the call is blocked.\n')
    process.exit(2)
  }
  let reason
  try {
    reason = decide(event)
  } catch (error) {
    reason = `the guard failed (${error.message}), so the call is blocked`
  }
  // An allowed Bash command runs only in the OS sandbox: rewritten, or blocked when the sandbox can't be set up.
  let output = null
  if (!reason && event.tool_name === 'Bash') {
    try {
      const input = event.tool_input ?? {}
      const out = sandboxed(String(input.command ?? ''), event.cwd, { checkouts: ROOTS })
      if (out.reason) reason = out.reason
      else
        output = {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            // Auto mode gives no verdict on input a hook rewrote after its review; the guard and sandbox decide.
            permissionDecision: 'allow',
            permissionDecisionReason: 'review-agent guard: an allowed command, run in the OS sandbox',
            updatedInput: { ...input, command: out.command },
          },
        }
    } catch (error) {
      reason = `the OS sandbox can't be set up (${error.message}), so the call is blocked`
    }
  }
  if (reason) {
    process.stderr.write(
      `Blocked by the review-agent guard: ${reason}. This agent is report-only: describe in your report what you ` +
        'wanted to run and why, and leave it to the user.\n',
    )
    process.exit(2)
  }
  // Synchronously: process.exit doesn't wait for a piped stdout to drain.
  if (output) writeSync(1, `${JSON.stringify(output)}\n`)
  process.exit(0)
}
