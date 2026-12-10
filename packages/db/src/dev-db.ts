import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { type EmbeddedInstance, startEmbeddedPostgres } from './embedded'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const dataDir = resolve(repoRoot, '.data/pg')
const port = Number(process.env.DEV_DB_PORT ?? 5433)

// The superuser's password lives in .data/pg-password (gitignored, mode 600), never a fixed one: anything on this Mac
// that can reach 127.0.0.1 and knows it can run programs as you (`COPY … TO PROGRAM`). A database made before this
// file existed had the password `ow`: it is changed once, here. The new password is saved before anything uses it
// (.data/pg-password.pending while the change is under way), so a crash never leaves a password nobody knows.
const passwordFile = resolve(repoRoot, '.data/pg-password')
const pendingFile = `${passwordFile}.pending`
mkdirSync(dirname(dataDir), { recursive: true })

const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').trim() : '')
const save = (file: string, value: string) => {
  writeFileSync(file, `${value}\n`, { mode: 0o600 })
  chmodSync(file, 0o600) // an existing file keeps its mode otherwise
}
const start = (password: string) =>
  startEmbeddedPostgres({ dataDir, port, database: 'optiply_workflows', persistent: true, password })

let password = read(passwordFile) // an empty file counts as none
let pg: EmbeddedInstance
let rotated = false
if (password) {
  pg = await start(password).catch((error) => {
    if (!String(error).includes('password authentication failed')) throw error
    throw new Error(
      `${passwordFile} doesn't open ${dataDir}. If the database is older than that file (restored from a backup, ` +
        'say), it still has the old fixed password: empty the file and run this again to change it.',
    )
  })
} else if (!existsSync(`${dataDir}/PG_VERSION`)) {
  // A new database: its password is on disk before initdb sets it.
  password = randomBytes(18).toString('base64url')
  save(passwordFile, password)
  pg = await start(password)
} else {
  // The old fixed password, changed to the pending one (kept from an earlier try that stopped half way).
  password = read(pendingFile) || randomBytes(18).toString('base64url')
  save(pendingFile, password)
  let old: EmbeddedInstance | null = null
  try {
    old = await start('ow')
    const sql = postgres(old.url, { max: 1, onnotice: () => {} })
    try {
      await sql.unsafe(`alter role ow password '${password}'`)
    } finally {
      await sql.end()
    }
    await old.stop()
  } catch (error) {
    // stop() never settles when the server already exited: 5 seconds at most.
    await Promise.race([old?.stop().catch(() => {}), new Promise((done) => setTimeout(done, 5000).unref())])
    // Changed already, by a try that stopped before saving it? Then the pending one opens it.
    try {
      await (await start(password)).stop()
    } catch {
      throw error
    }
  }
  save(passwordFile, password)
  rmSync(pendingFile, { force: true })
  rotated = true
  pg = await start(password)
}
console.log(`Dev Postgres running.\n  DATABASE_URL=${pg.url}\nPress Ctrl+C to stop.`)
if (rotated) console.log('  (The password changed from the old fixed one: update DATABASE_URL in .env.)')

const shutdown = async () => {
  await pg.stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
