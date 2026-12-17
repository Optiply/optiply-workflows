import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { posix } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { FileType, Client as FtpClient } from 'basic-ftp'
import ssh2 from 'ssh2'
import { isPrivateAddress } from './net-guard'
import { readPrivateKey, SshKeyError } from './ssh/keys'
import { ConnectorError } from './types'

/** What workflow code passes to `ftp.connect(...)`. Logins come from the code (config vars), as in Retool. */
export interface CodeFtpConnectOptions {
  /** Default `ftp`. */
  protocol?: 'ftp' | 'sftp'
  host: string
  /** Default 21 (FTP) or 22 (SFTP). */
  port?: number
  user?: string
  /** The same as `user` (paramiko's and ssh2's name). */
  username?: string
  password?: string
  /** FTP only: `true` for explicit TLS (AUTH TLS), `'implicit'` for implicit TLS. Default `false`: plain FTP. */
  secure?: boolean | 'implicit'
  /** SFTP: an OpenSSH, PEM or PuTTY `.ppk` private key, opened with `passphrase` when it's encrypted. */
  privateKey?: string
  passphrase?: string
  /**
   * SFTP: the server's host key, `SHA256:…` as `ssh-keygen -lf` prints it. Without it any host key is accepted
   * (as Retool's paramiko code did, AutoAddPolicy); `connect` returns the key it saw, to pin it later.
   */
  hostFingerprint?: string
}

/** One entry of `list(path)`. */
export interface CodeFtpEntry {
  name: string
  type: 'file' | 'directory' | 'link' | 'unknown'
  size: number
  /** ISO 8601, or null when the server doesn't say. */
  modifiedAt: string | null
}

export type CodeFtpEncoding = 'utf8' | 'latin1' | 'base64'
const ENCODINGS = new Set<CodeFtpEncoding>(['utf8', 'latin1', 'base64'])

export interface CodeFtpOptions {
  /** Allow loopback, private and link-local addresses (development and tests). Off by default. */
  allowPrivateNetwork?: boolean
  /** The largest file `download` reads and `upload` sends. Default 20 MB (the file crosses into the sandbox whole). */
  maxFileBytes?: number
  /** Connections one piece of code may have open at once. Default 4. */
  maxConnections?: number
  /** Connecting, and any single operation going quiet for this long, fails. Default 30 s. */
  timeoutMs?: number
}

/**
 * FTP, FTPS and SFTP for workflow code (`ftp.connect(...)` in JavaScript code blocks), the way `fetch` is: the
 * server holds the connections and code calls them through the sandbox's host bridge. As with `fetch`, there's no
 * host allowlist, but private, loopback, link-local (cloud metadata) and other internal addresses are refused: the
 * host is resolved and checked here, and the connection goes to the checked address (no second lookup to rebind).
 * FTP's data connections go to that same address too (basic-ftp refuses a PASV answer naming another host, and EPSV
 * names none). Files are capped both ways. One per process; each run of code gets its own {@link CodeFtpSessions}.
 */
export class CodeFtp {
  readonly allowPrivate: boolean
  readonly maxFileBytes: number
  readonly maxConnections: number
  readonly timeoutMs: number

  constructor(opts: CodeFtpOptions = {}) {
    this.allowPrivate = opts.allowPrivateNetwork ?? false
    this.maxFileBytes = opts.maxFileBytes ?? 20 * 1024 * 1024
    this.maxConnections = opts.maxConnections ?? 4
    this.timeoutMs = opts.timeoutMs ?? 30_000
  }

  /** The connections of one run of code: `closeAll()` when it finishes, and on `signal` they're closed at once. */
  sessions(signal: AbortSignal): CodeFtpSessions {
    return new CodeFtpSessions(this, signal)
  }
}

interface Session {
  protocol: 'ftp' | 'sftp'
  list(path: string): Promise<CodeFtpEntry[]>
  download(path: string): Promise<Buffer>
  upload(path: string, data: Buffer): Promise<void>
  cd(path: string): Promise<void>
  pwd(): Promise<string>
  close(): void
}

/** The open connections of one run of code, by id. The sandbox calls {@link call} with a method name and arguments. */
export class CodeFtpSessions {
  private readonly open = new Map<string, Session>()
  private nextId = 1
  private closed = false

  constructor(
    private readonly ftp: CodeFtp,
    private readonly signal: AbortSignal,
  ) {
    if (signal.aborted) this.closed = true
    else signal.addEventListener('abort', () => this.closeAll(), { once: true })
  }

  /** `connect(options)`, `list(id, path)`, `download(id, path, encoding)`, `upload(id, path, content, encoding)`, `cd(id, path)`, `pwd(id)`, `close(id)`. */
  async call(method: string, args: unknown[]): Promise<unknown> {
    if (this.closed || this.signal.aborted) throw new ConnectorError('aborted', 'The code has finished')
    if (method === 'connect') return this.connect(args[0])
    const id = String(args[0])
    const session = this.open.get(id)
    if (!session) throw new ConnectorError('invalid_query', 'This connection is closed')
    switch (method) {
      case 'list':
        return session.list(remotePath(args[1], ''))
      case 'download': {
        const data = await session.download(remotePath(args[1]))
        return data.toString(encoding(args[2]))
      }
      case 'upload': {
        if (typeof args[2] !== 'string')
          throw new ConnectorError('invalid_query', 'upload takes the file content as a string')
        const data = Buffer.from(args[2], encoding(args[3]))
        if (data.length > this.ftp.maxFileBytes) throw tooLarge(this.ftp.maxFileBytes)
        await session.upload(remotePath(args[1]), data)
        return { size: data.length }
      }
      case 'cd':
        await session.cd(remotePath(args[1]))
        return null
      case 'pwd':
        return session.pwd()
      case 'close':
        this.open.delete(id)
        session.close()
        return null
      default:
        throw new ConnectorError('invalid_query', `Unknown FTP method ${method}`)
    }
  }

  closeAll(): void {
    this.closed = true
    for (const session of this.open.values()) session.close()
    this.open.clear()
  }

  private async connect(
    raw: unknown,
  ): Promise<{ id: string; protocol: string; hostFingerprint: string | null }> {
    const options = connectOptions(raw)
    if (this.open.size >= this.ftp.maxConnections) {
      throw new ConnectorError(
        'invalid_query',
        `At most ${this.ftp.maxConnections} FTP connections can be open at once: close one first`,
      )
    }
    const address = await this.resolve(options.host)
    let session: Session & { hostFingerprint?: string }
    if (options.protocol === 'sftp') session = await openSftp(options, address, this.ftp, this.signal)
    else session = await openFtp(options, address, this.ftp, this.signal)
    if (this.closed || this.signal.aborted) {
      session.close()
      throw new ConnectorError('aborted', 'The code has finished')
    }
    const id = String(this.nextId++)
    this.open.set(id, session)
    return { id, protocol: session.protocol, hostFingerprint: session.hostFingerprint ?? null }
  }

  /** The address to connect to: checked here, and used as it is (no second lookup that could rebind). */
  private async resolve(host: string): Promise<string> {
    const literal = host.replace(/^\[|\]$/g, '')
    if (isIP(literal)) {
      if (!this.ftp.allowPrivate && isPrivateAddress(literal)) {
        throw new ConnectorError('blocked', `${host} is a private address`)
      }
      return literal
    }
    let addresses: { address: string }[]
    try {
      addresses = await lookup(host, { all: true })
    } catch (err) {
      throw new ConnectorError('connection', `Can't find ${host}: ${(err as Error).message}`)
    }
    const bad = addresses.find((a) => isPrivateAddress(a.address))
    if (!this.ftp.allowPrivate && bad) {
      throw new ConnectorError('blocked', `${host} resolves to a private address (${bad.address})`)
    }
    const first = addresses[0]
    if (!first) throw new ConnectorError('connection', `Can't find ${host}`)
    return first.address
  }
}

function connectOptions(raw: unknown): CodeFtpConnectOptions & { protocol: 'ftp' | 'sftp'; port: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConnectorError('invalid_query', 'ftp.connect takes an object: { host, user, password, … }')
  }
  const o = raw as Record<string, unknown>
  const protocol = o.protocol ?? 'ftp'
  if (protocol !== 'ftp' && protocol !== 'sftp') {
    throw new ConnectorError('invalid_query', `protocol must be 'ftp' or 'sftp' (got ${String(protocol)})`)
  }
  if (typeof o.host !== 'string' || !o.host.trim() || /[\s/]/.test(o.host.trim())) {
    throw new ConnectorError('invalid_query', 'host must be a host name or address, like ftp.example.com')
  }
  const port = o.port === undefined || o.port === null ? (protocol === 'sftp' ? 22 : 21) : Number(o.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConnectorError('invalid_query', `port must be a number from 1 to 65535 (got ${String(o.port)})`)
  }
  for (const key of [
    'user',
    'username',
    'password',
    'privateKey',
    'passphrase',
    'hostFingerprint',
  ] as const) {
    if (o[key] !== undefined && o[key] !== null && typeof o[key] !== 'string') {
      throw new ConnectorError('invalid_query', `${key} must be a string`)
    }
  }
  if (o.secure !== undefined && o.secure !== true && o.secure !== false && o.secure !== 'implicit') {
    throw new ConnectorError('invalid_query', "secure must be true, false or 'implicit'")
  }
  if (protocol === 'ftp' && (o.privateKey || o.hostFingerprint)) {
    throw new ConnectorError('invalid_query', "privateKey and hostFingerprint are for protocol: 'sftp'")
  }
  if (protocol === 'sftp' && o.secure) {
    throw new ConnectorError('invalid_query', 'secure is for FTP: SFTP is always encrypted')
  }
  return {
    protocol,
    host: o.host.trim(),
    port,
    user: (o.user ?? o.username ?? undefined) as string | undefined,
    password: (o.password ?? undefined) as string | undefined,
    secure: (o.secure ?? false) as boolean | 'implicit',
    privateKey: (o.privateKey || undefined) as string | undefined,
    passphrase: (o.passphrase || undefined) as string | undefined,
    hostFingerprint: (o.hostFingerprint || undefined) as string | undefined,
  }
}

/** A remote path: a string without control characters (CR/LF would start a new FTP command). */
function remotePath(value: unknown, fallback?: string): string {
  if ((value === undefined || value === null) && fallback !== undefined) return fallback
  if (typeof value !== 'string' || (fallback === undefined && !value)) {
    throw new ConnectorError('invalid_query', 'The path must be a string, like /out/stock.xml')
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new ConnectorError('invalid_query', "A path can't hold control characters (line breaks, tabs)")
  }
  return value
}

function encoding(value: unknown): CodeFtpEncoding {
  if (value === undefined || value === null) return 'utf8'
  if (typeof value === 'string' && ENCODINGS.has(value as CodeFtpEncoding)) return value as CodeFtpEncoding
  throw new ConnectorError(
    'invalid_query',
    `encoding must be 'utf8', 'latin1' or 'base64' (got ${String(value)})`,
  )
}

function tooLarge(max: number): ConnectorError {
  return new ConnectorError('too_large', `The file is larger than ${Math.round(max / 1024 / 1024)} MB`)
}

/** Collects a download, failing once it passes `max` bytes. */
class Collector extends Writable {
  private readonly chunks: Buffer[] = []
  private size = 0
  exceeded = false

  constructor(private readonly max: number) {
    super()
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, done: (err?: Error) => void): void {
    this.size += chunk.length
    if (this.size > this.max) {
      this.exceeded = true
      done(tooLarge(this.max))
      return
    }
    this.chunks.push(chunk)
    done()
  }

  data(): Buffer {
    return Buffer.concat(this.chunks)
  }
}

// FTP and FTPS (basic-ftp).

const FTP_TYPES: Record<number, CodeFtpEntry['type']> = {
  [FileType.File]: 'file',
  [FileType.Directory]: 'directory',
  [FileType.SymbolicLink]: 'link',
}

async function openFtp(
  options: ReturnType<typeof connectOptions>,
  address: string,
  ftp: CodeFtp,
  signal: AbortSignal,
): Promise<Session> {
  // allowSeparateTransferHost stays false (the default): a PASV answer naming another host than `address` fails.
  const client = new FtpClient(ftp.timeoutMs, { allowSeparateTransferHost: false })
  const onAbort = () => client.close()
  signal.addEventListener('abort', onAbort, { once: true })
  // TLS checks the certificate against the name the code gave, while the socket goes to the checked address.
  const servername = isIP(options.host.replace(/^\[|\]$/g, '')) ? undefined : options.host
  try {
    await client.access({
      host: address,
      port: options.port,
      user: options.user,
      password: options.password,
      secure: options.secure,
      secureOptions: { host: options.host, ...(servername && { servername }) },
    })
  } catch (err) {
    signal.removeEventListener('abort', onAbort)
    client.close()
    throw ftpError(err, signal, `Can't connect to ${options.host}`)
  }
  // One operation at a time on an FTP control connection: calls made together wait their turn.
  let queue: Promise<unknown> = Promise.resolve()
  const run = <T>(op: () => Promise<T>): Promise<T> => {
    const next = queue.then(op, op)
    queue = next.catch(() => {})
    return next.catch((err) => {
      throw ftpError(err, signal)
    })
  }
  return {
    protocol: 'ftp',
    list: (path) =>
      run(async () =>
        (await client.list(path)).map((f) => ({
          name: f.name,
          type: FTP_TYPES[f.type] ?? 'unknown',
          size: f.size,
          modifiedAt: f.modifiedAt ? f.modifiedAt.toISOString() : null,
        })),
      ),
    download: (path) =>
      run(async () => {
        const sink = new Collector(ftp.maxFileBytes)
        try {
          await client.downloadTo(sink, path)
        } catch (err) {
          // The transfer was cut off mid-way: the control connection's state is unknown, so it's closed.
          if (sink.exceeded) {
            client.close()
            throw tooLarge(ftp.maxFileBytes)
          }
          throw err
        }
        return sink.data()
      }),
    upload: (path, data) =>
      run(async () => {
        await client.uploadFrom(Readable.from([data]), path)
      }),
    cd: (path) =>
      run(async () => {
        await client.cd(path)
      }),
    pwd: () => run(() => client.pwd()),
    close: () => {
      signal.removeEventListener('abort', onAbort)
      client.close()
    },
  }
}

function ftpError(err: unknown, signal: AbortSignal, prefix?: string): Error {
  if (err instanceof ConnectorError) return err
  if (signal.aborted) return new ConnectorError('aborted', 'The FTP connection was closed: the code stopped')
  const message = err instanceof Error ? err.message : String(err)
  return new ConnectorError('connection', prefix ? `${prefix}: ${message}` : message)
}

// SFTP (ssh2).

// The file type bits of an SFTP mode. (Not as octal object keys: biome's useSimpleNumberKeys fix rewrites those
// into wrong decimals.)
const S_IFMT = 0o170000
const S_IFREG = 0o100000
const S_IFDIR = 0o040000
const S_IFLNK = 0o120000
function sftpType(mode: number): CodeFtpEntry['type'] {
  const kind = mode & S_IFMT
  if (kind === S_IFREG) return 'file'
  if (kind === S_IFDIR) return 'directory'
  if (kind === S_IFLNK) return 'link'
  return 'unknown'
}

/** `SHA256:<base64 without padding>`, as `ssh-keygen -lf` prints it. */
function fingerprintOf(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
}

function normalizeFingerprint(value: string): string {
  const trimmed = value.trim().replace(/=+$/, '')
  return trimmed.startsWith('SHA256:') ? trimmed : `SHA256:${trimmed}`
}

async function openSftp(
  options: ReturnType<typeof connectOptions>,
  address: string,
  ftp: CodeFtp,
  signal: AbortSignal,
): Promise<Session & { hostFingerprint: string }> {
  let privateKey: string | undefined
  if (options.privateKey) {
    try {
      privateKey = readPrivateKey(options.privateKey, options.passphrase).privateKey
    } catch (err) {
      if (err instanceof SshKeyError) throw new ConnectorError('invalid_query', `privateKey: ${err.message}`)
      throw err
    }
  }
  if (!privateKey && options.password === undefined) {
    throw new ConnectorError('invalid_query', 'SFTP needs a password or a privateKey')
  }
  const expected = options.hostFingerprint ? normalizeFingerprint(options.hostFingerprint) : undefined
  let seen = ''
  const conn = new ssh2.Client()
  const onAbort = () => conn.end()
  signal.addEventListener('abort', onAbort, { once: true })
  let sftp: ssh2.SFTPWrapper
  try {
    await new Promise<void>((resolve, reject) => {
      conn.once('ready', () => resolve())
      conn.once('error', reject)
      conn.once('close', () => reject(new Error('The connection closed')))
      conn.connect({
        host: address,
        port: options.port,
        username: options.user ?? '',
        ...(options.password !== undefined && { password: options.password }),
        ...(privateKey && { privateKey }),
        readyTimeout: ftp.timeoutMs,
        hostVerifier: (key: Buffer) => {
          seen = fingerprintOf(key)
          return !expected || seen === expected
        },
      })
    })
    sftp = await new Promise<ssh2.SFTPWrapper>((resolve, reject) =>
      conn.sftp((err, s) => (err ? reject(err) : resolve(s))),
    )
  } catch (err) {
    signal.removeEventListener('abort', onAbort)
    conn.end()
    if (expected && seen && seen !== expected) {
      throw new ConnectorError(
        'connection',
        `${options.host}'s host key is ${seen}, not the hostFingerprint given (${expected})`,
      )
    }
    throw ftpError(err, signal, `Can't connect to ${options.host}`)
  }
  conn.on('error', () => {}) // later errors fail the operation that meets them

  const call = <T>(op: (done: (err: Error | null | undefined, value?: T) => void) => void): Promise<T> =>
    new Promise<T>((resolve, reject) =>
      op((err, value) => (err ? reject(ftpError(err, signal)) : resolve(value as T))),
    )
  let cwd = await call<string>((done) => sftp.realpath('.', done))
  const resolvePath = (path: string) => posix.resolve(cwd, path || '.')

  return {
    protocol: 'sftp',
    hostFingerprint: seen,
    list: async (path) => {
      const entries = await call<ssh2.FileEntryWithStats[]>((done) => sftp.readdir(resolvePath(path), done))
      return entries.map((e) => ({
        name: e.filename,
        type: sftpType(e.attrs.mode),
        size: e.attrs.size,
        modifiedAt: e.attrs.mtime ? new Date(e.attrs.mtime * 1000).toISOString() : null,
      }))
    },
    download: async (path) => {
      const full = resolvePath(path)
      const stats = await call<ssh2.Stats>((done) => sftp.stat(full, done))
      if (stats.size > ftp.maxFileBytes) throw tooLarge(ftp.maxFileBytes)
      const sink = new Collector(ftp.maxFileBytes)
      await new Promise<void>((resolve, reject) => {
        const source = sftp.createReadStream(full)
        source.on('error', (err: Error) => reject(ftpError(err, signal)))
        sink.on('error', (err) => {
          source.destroy()
          reject(err)
        })
        sink.on('finish', () => resolve())
        source.pipe(sink)
      })
      return sink.data()
    },
    upload: async (path, data) => {
      const full = resolvePath(path)
      await new Promise<void>((resolve, reject) => {
        const target = sftp.createWriteStream(full)
        target.on('error', (err: Error) => reject(ftpError(err, signal)))
        target.on('close', () => resolve())
        target.end(data)
      })
    },
    cd: async (path) => {
      const full = await call<string>((done) => sftp.realpath(resolvePath(path), done))
      const stats = await call<ssh2.Stats>((done) => sftp.stat(full, done))
      if (!stats.isDirectory()) throw new ConnectorError('invalid_query', `${path} isn't a folder`)
      cwd = full
    },
    pwd: async () => cwd,
    close: () => {
      signal.removeEventListener('abort', onAbort)
      conn.end()
    },
  }
}
