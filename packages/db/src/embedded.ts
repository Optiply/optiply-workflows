import { existsSync } from 'node:fs'
import EmbeddedPostgres from 'embedded-postgres'

export interface EmbeddedInstance {
  url: string
  stop: () => Promise<void>
}

/**
 * Boots a local Postgres from the `embedded-postgres` npm binaries — used for dev and tests so contributors
 * don't need Docker. Production always uses a real Postgres via DATABASE_URL.
 *
 * `password` is the superuser's: never a fixed one. Anything on this Mac that can reach 127.0.0.1 (the review agents'
 * OS sandbox can) and knows it can run programs as the user (`COPY … TO PROGRAM`). Base64url only: it goes into a URL.
 */
export async function startEmbeddedPostgres(opts: {
  dataDir: string
  port: number
  database: string
  persistent: boolean
  password: string
}): Promise<EmbeddedInstance> {
  const user = 'ow'
  const { password } = opts
  const exists = existsSync(`${opts.dataDir}/PG_VERSION`)
  // A new database never gets a weak password; an existing one is opened with the password it has (dev-db changes the
  // old fixed one once).
  if (!/^[A-Za-z0-9_-]{16,}$/.test(password) && !(opts.persistent && exists))
    throw new Error('the embedded Postgres password must be base64url, 16 characters or more')
  const pg = new EmbeddedPostgres({
    databaseDir: opts.dataDir,
    user,
    password,
    port: opts.port,
    persistent: opts.persistent,
    onLog: () => {},
    // 127.0.0.1 only and no Unix socket (it went to /tmp), so the tests also run in the review agents' OS sandbox
    // (writes only to its own folder). The URL below is 127.0.0.1; embedded-postgres's own createDatabase connects to
    // "localhost", which Node resolves from /etc/hosts and tries ::1 then 127.0.0.1. Connect with `psql -h 127.0.0.1`.
    // Its dynamic shared memory is a file in the data folder (mmap): POSIX memory would outlive a killed server
    // until reboot, and the sandbox can't list it to clean it up. initdb picks a type of its own and writes it to
    // postgresql.conf (System V where POSIX is refused, which runs out with a few servers at once), so it gets it too.
    initdbFlags: ['--set', 'dynamic_shared_memory_type=mmap'],
    postgresFlags: [
      '-c',
      'listen_addresses=127.0.0.1',
      '-c',
      'unix_socket_directories=',
      '-c',
      'dynamic_shared_memory_type=mmap',
    ],
  })
  if (!exists) await pg.initialise()
  // embedded-postgres rejects with no value when the server exits at once (the port in use, say).
  await pg.start().catch((err: unknown) => {
    throw err ?? new Error(`Postgres didn't start on port ${opts.port} (is the port in use?)`)
  })
  try {
    await pg.createDatabase(opts.database)
  } catch (err) {
    if (!String(err).includes('already exists')) {
      // A wrong password, say: don't leave a server running that nobody holds. (stop() never settles when the server
      // already exited: wait 5 seconds at most.)
      await Promise.race([pg.stop().catch(() => {}), new Promise((done) => setTimeout(done, 5000).unref())])
      throw err
    }
  }
  return {
    url: `postgres://${user}:${password}@127.0.0.1:${opts.port}/${opts.database}`,
    stop: () => pg.stop(),
  }
}
