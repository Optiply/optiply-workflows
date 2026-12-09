import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { startEmbeddedPostgres } from './embedded'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const dataDir = resolve(repoRoot, '.data/pg')
const port = Number(process.env.DEV_DB_PORT ?? 5433)

// The superuser's password lives in .data/pg-password (gitignored, mode 600), never a fixed one: anything on this Mac
// that can reach 127.0.0.1 and knows it can run programs as you (`COPY … TO PROGRAM`). The review agents' OS sandbox
// reaches 127.0.0.1 but can't read the main checkout. A database made before this file existed had the password `ow`:
// it is changed once, here.
const passwordFile = resolve(repoRoot, '.data/pg-password')
mkdirSync(dirname(dataDir), { recursive: true })
let password = existsSync(passwordFile) ? readFileSync(passwordFile, 'utf8').trim() : ''
let rotateFrom: string | null = null
if (!password) {
  password = randomBytes(18).toString('base64url')
  if (existsSync(`${dataDir}/PG_VERSION`)) rotateFrom = 'ow'
}

const pg = await startEmbeddedPostgres({
  dataDir,
  port,
  database: 'optiply_workflows',
  persistent: true,
  password: rotateFrom ?? password,
})
if (rotateFrom) {
  const sql = postgres(pg.url, { max: 1, onnotice: () => {} })
  try {
    await sql.unsafe(`alter role ow password '${password}'`)
  } finally {
    await sql.end()
  }
}
if (!existsSync(passwordFile)) writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 })
const url = pg.url.replace(`:${rotateFrom ?? password}@`, `:${password}@`)
console.log(`Dev Postgres running.\n  DATABASE_URL=${url}\nPress Ctrl+C to stop.`)
if (rotateFrom) console.log('  (The password changed from the old fixed one: update DATABASE_URL in .env.)')

const shutdown = async () => {
  await pg.stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
