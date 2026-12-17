import { createHash } from 'node:crypto'
import type { LookupAddress, LookupOptions } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { posix } from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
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
  /** Connections one run of code may have open (or opening) at once. Default 4. */
  maxConnections?: number
  /** Connections the whole process may have open at once, over every run. Default 16. */
  maxProcessConnections?: number
  /**
   * File bytes the whole process may hold in transfers at once (downloads as they arrive, uploads as they're sent).
   * Default 40 MB: a file is copied a few times on its way into the sandbox, and the VM is small.
   */
  maxBytesInFlight?: number
  /** The largest folder listing, in bytes as the server sends it. Default 4 MB. */
  maxListingBytes?: number
  /** The most entries one listing returns. Default 20,000. */
  maxListEntries?: number
  /** Connecting, and any single operation going quiet for this long, fails. Default 30 s. */
  timeoutMs?: number
  /** How host names are looked up (tests). Default: the system resolver, every address. */
  resolveHost?: (host: string) => Promise<{ address: string; family: number }[]>
}

/**
 * FTP, FTPS and SFTP for workflow code (`ftp.connect(...)` in JavaScript code blocks), the way `fetch` is: the
 * server holds the connections and code calls them through the sandbox's host bridge. As with `fetch`, there's no
 * host allowlist, but private, loopback, link-local (cloud metadata) and other internal addresses are refused: the
 * host is resolved and checked here, and every socket goes to the checked address (TLS is given only the name to check
 * the certificate against, and a lookup pinned to that address, so nothing looks the name up again to rebind).
 * FTP's data connections go to that same address too (basic-ftp refuses a PASV answer naming another host, and EPSV
 * names none). Files, listings, connections and the bytes in flight are capped, per run of code and per process.
 * One per process; each run of code gets its own {@link CodeFtpSessions}.
 */
export class CodeFtp {
  readonly allowPrivate: boolean
  readonly maxFileBytes: number
  readonly maxConnections: number
  readonly maxProcessConnections: number
  readonly maxBytesInFlight: number
  readonly maxListingBytes: number
  readonly maxListEntries: number
  readonly timeoutMs: number
  readonly resolveHost: (host: string) => Promise<{ address: string; family: number }[]>
  private connections = 0
  private bytes = 0

  constructor(opts: CodeFtpOptions = {}) {
    this.allowPrivate = opts.allowPrivateNetwork ?? false
    this.maxFileBytes = opts.maxFileBytes ?? 20 * 1024 * 1024
    this.maxConnections = opts.maxConnections ?? 4
    this.maxProcessConnections = opts.maxProcessConnections ?? 16
    this.maxBytesInFlight = opts.maxBytesInFlight ?? 40 * 1024 * 1024
    this.maxListingBytes = opts.maxListingBytes ?? 4 * 1024 * 1024
    this.maxListEntries = opts.maxListEntries ?? 20_000
    this.timeoutMs = opts.timeoutMs ?? 30_000
    this.resolveHost = opts.resolveHost ?? ((host) => lookup(host, { all: true }))
  }

  /** The connections of one run of code: `closeAll()` when it finishes, and on `signal` they're closed at once. */
  sessions(signal: AbortSignal): CodeFtpSessions {
    return new CodeFtpSessions(this, signal)
  }

  /** What the process holds now (tests, metrics). */
  get inUse(): { connections: number; bytesInFlight: number } {
    return { connections: this.connections, bytesInFlight: this.bytes }
  }

  /** Takes one of the process's connections; the returned function gives it back (once, however often called). */
  acquireConnection(): () => void {
    if (this.connections >= this.maxProcessConnections) {
      throw new ConnectorError(
        'connection',
        `The server has ${this.maxProcessConnections} FTP connections open, its limit: try again later`,
      )
    }
    this.connections++
    let released = false
    return () => {
      if (released) return
      released = true
      this.connections--
    }
  }

  /** A share of the process's bytes in flight: `take(n)` throws past the limit, `release()` gives it all back. */
  budget(): ByteBudget {
    let held = 0
    return {
      take: (n) => {
        if (this.bytes + n > this.maxBytesInFlight) {
          throw new ConnectorError(
            'too_large',
            `FTP transfers on this server hold at most ${mb(this.maxBytesInFlight)} MB at once: try again later`,
          )
        }
        this.bytes += n
        held += n
      },
      release: () => {
        this.bytes -= held
        held = 0
      },
    }
  }
}

export interface ByteBudget {
  take(n: number): void
  release(): void
}

interface Session {
  protocol: 'ftp' | 'sftp'
  hostFingerprint?: string
  list(path: string): Promise<CodeFtpEntry[]>
  download(path: string, budget: ByteBudget): Promise<Buffer>
  upload(path: string, data: Buffer): Promise<void>
  cd(path: string): Promise<void>
  pwd(): Promise<string>
  /** The connection is gone (closed after an error or a timeout, or by the server). */
  isClosed(): boolean
  close(): void
}

/** The open connections of one run of code, by id. The sandbox calls {@link call} with a method name and arguments. */
export class CodeFtpSessions {
  private readonly open = new Map<string, { session: Session; release: () => void }>()
  /** Connections being opened: they count toward the limit from the start, so parallel connects can't pass it. */
  private pending = 0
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
    if (this.closed || this.signal.aborted) throw aborted()
    if (method === 'connect') return this.connect(args[0])
    const id = String(args[0])
    if (method === 'close') {
      this.drop(id)
      return null
    }
    const session = this.live(id)
    switch (method) {
      case 'list':
        return session.list(remotePath(args[1], ''))
      case 'download': {
        // Checked before anything is transferred.
        const enc = encoding(args[2])
        const path = remotePath(args[1])
        const budget = this.ftp.budget()
        try {
          const data = await this.settle(id, session.download(path, budget))
          return data.toString(enc)
        } finally {
          budget.release()
        }
      }
      case 'upload': {
        const enc = encoding(args[3])
        const path = remotePath(args[1])
        const data = encodeContent(args[2], enc)
        if (data.length > this.ftp.maxFileBytes) throw tooLarge(this.ftp.maxFileBytes)
        const budget = this.ftp.budget()
        budget.take(data.length)
        try {
          await this.settle(id, session.upload(path, data))
          return { size: data.length }
        } finally {
          budget.release()
        }
      }
      case 'cd':
        await this.settle(id, session.cd(remotePath(args[1])))
        return null
      case 'pwd':
        return this.settle(id, session.pwd())
      default:
        throw new ConnectorError('invalid_query', `Unknown FTP method ${method}`)
    }
  }

  closeAll(): void {
    this.closed = true
    for (const id of [...this.open.keys()]) this.drop(id)
  }

  /** An open connection, or an error saying it's closed (a dead one is dropped, freeing its place). */
  private live(id: string): Session {
    const entry = this.open.get(id)
    if (entry?.session.isClosed()) this.drop(id)
    const session = this.open.get(id)?.session
    if (!session) throw new ConnectorError('invalid_query', 'This connection is closed')
    return session
  }

  /** Waits for an operation; if it left the connection dead (a timeout, a cut-off transfer), drops it. */
  private async settle<T>(id: string, op: Promise<T>): Promise<T> {
    try {
      return await op
    } finally {
      if (this.open.get(id)?.session.isClosed()) this.drop(id)
    }
  }

  private drop(id: string): void {
    const entry = this.open.get(id)
    if (!entry) return
    this.open.delete(id)
    entry.session.close()
    entry.release()
  }

  private async connect(
    raw: unknown,
  ): Promise<{ id: string; protocol: string; hostFingerprint: string | null }> {
    const options = connectOptions(raw)
    for (const [id, entry] of this.open) if (entry.session.isClosed()) this.drop(id)
    if (this.open.size + this.pending >= this.ftp.maxConnections) {
      throw new ConnectorError(
        'invalid_query',
        `At most ${this.ftp.maxConnections} FTP connections can be open at once: close one first`,
      )
    }
    const release = this.ftp.acquireConnection()
    const id = String(this.nextId++)
    let session: Session
    this.pending++
    try {
      const address = await this.resolve(options.host)
      // A cancel during the lookup: don't connect (or send the login) at all.
      if (this.closed || this.signal.aborted) throw aborted()
      const gone = () => this.drop(id)
      session =
        options.protocol === 'sftp'
          ? await openSftp(options, address, this.ftp, this.signal, gone)
          : await openFtp(options, address, this.ftp, this.signal)
    } catch (err) {
      release()
      throw err
    } finally {
      this.pending--
    }
    if (this.closed || this.signal.aborted) {
      session.close()
      release()
      throw aborted()
    }
    this.open.set(id, { session, release })
    if (session.isClosed()) this.drop(id)
    return { id, protocol: session.protocol, hostFingerprint: session.hostFingerprint ?? null }
  }

  /** The address to connect to: checked here, and used as it is (no second lookup that could rebind). */
  private async resolve(host: string): Promise<string> {
    if (isIP(host)) {
      if (!this.ftp.allowPrivate && isPrivateAddress(host)) {
        throw new ConnectorError('blocked', `${host} is a private address`)
      }
      return host
    }
    let addresses: { address: string }[]
    try {
      addresses = await this.ftp.resolveHost(host)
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

function aborted(): ConnectorError {
  return new ConnectorError('aborted', 'The code has finished')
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
  // An IPv6 address may come in brackets ([2001:db8::1]); everything below wants it bare.
  const trimmed = o.host.trim()
  const unbracketed = trimmed.replace(/^\[(.*)\]$/, '$1')
  const host = isIP(unbracketed) ? unbracketed : trimmed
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
    host,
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

/**
 * Upload content as bytes, refusing what the encoding would silently change: Node drops characters that aren't
 * base64, cuts characters past U+00FF in latin1, and replaces lone surrogates in utf8.
 */
function encodeContent(content: unknown, enc: CodeFtpEncoding): Buffer {
  if (typeof content !== 'string') {
    throw new ConnectorError('invalid_query', 'upload takes the file content as a string')
  }
  if (enc === 'base64') {
    const compact = content.replace(/\s+/g, '')
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) {
      throw new ConnectorError('invalid_query', "The content isn't valid base64")
    }
    return Buffer.from(compact, 'base64')
  }
  if (enc === 'latin1') {
    const bad = /[\u0100-\uffff]/.exec(content) // past latin1 (astral characters' surrogates too)
    if (bad) {
      throw new ConnectorError(
        'invalid_query',
        `The content has a character latin1 can't hold (${JSON.stringify(bad[0])}): use utf8, or replace it`,
      )
    }
    return Buffer.from(content, 'latin1')
  }
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(content)) {
    throw new ConnectorError('invalid_query', 'The content has a broken character (a lone UTF-16 surrogate)')
  }
  return Buffer.from(content, 'utf8')
}

function mb(bytes: number): number {
  return Math.round(bytes / 1024 / 1024)
}

function tooLarge(max: number): ConnectorError {
  return new ConnectorError('too_large', `The file is larger than ${mb(max)} MB`)
}

function listingTooLarge(what: string): ConnectorError {
  return new ConnectorError('too_large', `The folder listing is too large (${what}): list a smaller folder`)
}

/** Collects a download, failing once it passes `max` bytes or the process's budget. */
class Collector extends Writable {
  private readonly chunks: Buffer[] = []
  private size = 0
  /** Why it stopped taking bytes: the transfer was cut off (the connection's state is unknown). */
  failure: Error | undefined

  constructor(
    private readonly max: number,
    private readonly budget: ByteBudget,
    private readonly onChunk?: () => void,
  ) {
    super()
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, done: (err?: Error) => void): void {
    this.onChunk?.()
    this.size += chunk.length
    try {
      if (this.size > this.max) throw tooLarge(this.max)
      this.budget.take(chunk.length)
    } catch (err) {
      this.failure = err as Error
      done(this.failure)
      return
    }
    this.chunks.push(chunk)
    done()
  }

  data(): Buffer {
    return Buffer.concat(this.chunks)
  }
}

/**
 * A `dns.lookup` that answers with the already checked address, whatever it's asked: given to TLS, so that if anything
 * there connects by name, it still reaches that address.
 */
function pinnedLookup(address: string) {
  const family = isIP(address)
  return (
    _hostname: string,
    options: LookupOptions,
    callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ) => {
    if (options?.all) callback(null, [{ address, family }])
    else callback(null, address, family)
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
  const client = new FtpClient(ftp.timeoutMs, {
    allowSeparateTransferHost: false,
    maxListingBytes: ftp.maxListingBytes,
  })
  const onAbort = () => client.close()
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) {
    signal.removeEventListener('abort', onAbort)
    throw aborted()
  }
  // TLS checks the certificate against the name the code gave (servername), while the socket goes to the checked
  // address. Not `host`: tls.connect lets options.host override the address basic-ftp passes, and would then look the
  // name up again (DNS rebinding past the check). The pinned lookup is a second lock on the same door.
  const servername = isIP(options.host) ? undefined : options.host
  try {
    await client.access({
      host: address,
      port: options.port,
      user: options.user,
      password: options.password,
      secure: options.secure,
      secureOptions: { ...(servername && { servername }), lookup: pinnedLookup(address) },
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
      run(async () => {
        let files: Awaited<ReturnType<FtpClient['list']>>
        try {
          files = await client.list(path)
        } catch (err) {
          if (/Maximum bytes exceeded/.test((err as Error).message)) {
            client.close() // cut off mid-transfer: the control connection's state is unknown
            throw listingTooLarge(`over ${mb(ftp.maxListingBytes)} MB`)
          }
          throw err
        }
        if (files.length > ftp.maxListEntries) throw listingTooLarge(`over ${ftp.maxListEntries} entries`)
        return files.map((f) => ({
          name: f.name,
          type: FTP_TYPES[f.type] ?? 'unknown',
          size: f.size,
          modifiedAt: f.modifiedAt ? f.modifiedAt.toISOString() : null,
        }))
      }),
    download: (path, budget) =>
      run(async () => {
        const sink = new Collector(ftp.maxFileBytes, budget)
        try {
          await client.downloadTo(sink, path)
        } catch (err) {
          if (sink.failure) {
            client.close() // cut off mid-transfer: the control connection's state is unknown
            throw sink.failure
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
    isClosed: () => client.closed,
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

/**
 * A remote SFTP path from the connection's folder and the path code gave, without ever involving this process's own
 * folder (path.resolve would, when the server's home isn't a `/` path, like `C:/Users/shop` on some Windows servers).
 */
export function sftpPath(cwd: string, path: string): string {
  const target = path || '.'
  if (target.startsWith('/') || /^[A-Za-z]:\//.test(target)) return posix.normalize(target)
  return posix.normalize(posix.join(cwd, target))
}

/** A timer that fails a transfer once nothing has moved for `ms`; `touch()` on every chunk. */
function idleTimer(ms: number, onIdle: () => void): { touch(): void; stop(): void } {
  let timer = setTimeout(onIdle, ms)
  return {
    touch: () => {
      clearTimeout(timer)
      timer = setTimeout(onIdle, ms)
    },
    stop: () => clearTimeout(timer),
  }
}

async function openSftp(
  options: ReturnType<typeof connectOptions>,
  address: string,
  ftp: CodeFtp,
  signal: AbortSignal,
  onGone: () => void,
): Promise<Session> {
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
  let closed = false
  let ready = false
  const conn = new ssh2.Client()
  conn.on('close', () => {
    closed = true
    if (ready) onGone()
  })
  const onAbort = () => conn.end()
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) {
    signal.removeEventListener('abort', onAbort)
    throw aborted()
  }
  const seconds = Math.round(ftp.timeoutMs / 1000)
  const timedOut = (what: string) => {
    conn.end()
    return new ConnectorError(
      'timeout',
      `SFTP ${what} got no answer in ${seconds} s: the connection was closed`,
    )
  }
  /** An SFTP request that fails (and closes the connection) when the server doesn't answer in time. */
  const timed = <T>(
    what: string,
    op: (done: (err: Error | null | undefined, value?: T) => void) => void,
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(timedOut(what)), ftp.timeoutMs)
      op((err, value) => {
        clearTimeout(timer)
        if (err) reject(ftpError(err, signal))
        else resolve(value as T)
      })
    })

  let sftp: ssh2.SFTPWrapper
  let cwd: string
  try {
    await new Promise<void>((resolve, reject) => {
      conn.once('ready', () => resolve())
      conn.once('error', reject)
      conn.once('close', () => reject(new Error('The connection closed')))
      // Servers that take the password only through keyboard-interactive (paramiko falls back to it too).
      conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) =>
        finish(prompts.map(() => options.password ?? '')),
      )
      conn.connect({
        host: address,
        port: options.port,
        username: options.user ?? '',
        ...(options.password !== undefined && { password: options.password, tryKeyboard: true }),
        ...(privateKey && { privateKey }),
        readyTimeout: ftp.timeoutMs,
        keepaliveInterval: 10_000,
        keepaliveCountMax: 3,
        hostVerifier: (key: Buffer) => {
          seen = fingerprintOf(key)
          return !expected || seen === expected
        },
      })
    })
    sftp = await timed<ssh2.SFTPWrapper>('session', (done) => conn.sftp(done))
    cwd = await timed<string>('realpath', (done) => sftp.realpath('.', done))
  } catch (err) {
    signal.removeEventListener('abort', onAbort)
    conn.end()
    if (expected && seen && seen !== expected) {
      throw new ConnectorError(
        'connection',
        `${options.host}'s host key is ${seen}, not the hostFingerprint given (${expected})`,
      )
    }
    // Setup steps' own errors (already ConnectorErrors) still say which connection failed.
    if (err instanceof ConnectorError && err.code === 'connection') {
      throw new ConnectorError('connection', `Can't connect to ${options.host}: ${err.message}`)
    }
    throw ftpError(err, signal, `Can't connect to ${options.host}`)
  }
  conn.on('error', () => {}) // later errors fail the operation that meets them
  ready = true

  const { STATUS_CODE } = ssh2.utils.sftp
  return {
    protocol: 'sftp',
    hostFingerprint: seen,
    list: async (path) => {
      const handle = await timed<Buffer>('opendir', (done) => sftp.opendir(sftpPath(cwd, path), done))
      const entries: CodeFtpEntry[] = []
      let bytes = 0
      try {
        for (;;) {
          const batch = await timed<ssh2.FileEntryWithStats[] | null>('readdir', (done) =>
            sftp.readdir(handle, (err, list) =>
              (err as { code?: number } | undefined)?.code === STATUS_CODE.EOF
                ? done(null, null)
                : done(err, list),
            ),
          )
          if (!batch) break
          for (const e of batch) {
            if (e.filename === '.' || e.filename === '..') continue
            bytes += e.filename.length + e.longname.length
            if (bytes > ftp.maxListingBytes) throw listingTooLarge(`over ${mb(ftp.maxListingBytes)} MB`)
            if (entries.length >= ftp.maxListEntries)
              throw listingTooLarge(`over ${ftp.maxListEntries} entries`)
            entries.push({
              name: e.filename,
              type: sftpType(e.attrs.mode),
              size: e.attrs.size,
              modifiedAt: e.attrs.mtime ? new Date(e.attrs.mtime * 1000).toISOString() : null,
            })
          }
        }
      } finally {
        if (!closed) sftp.close(handle, () => {})
      }
      return entries
    },
    download: async (path, budget) => {
      const full = sftpPath(cwd, path)
      const stats = await timed<ssh2.Stats>('stat', (done) => sftp.stat(full, done))
      if (stats.size > ftp.maxFileBytes) throw tooLarge(ftp.maxFileBytes)
      return new Promise<Buffer>((resolve, reject) => {
        const source = sftp.createReadStream(full)
        const idle = idleTimer(ftp.timeoutMs, () => {
          source.destroy()
          reject(timedOut('download'))
        })
        const sink = new Collector(ftp.maxFileBytes, budget, idle.touch)
        source.on('error', (err: Error) => {
          idle.stop()
          reject(ftpError(err, signal))
        })
        sink.on('error', (err) => {
          idle.stop()
          source.destroy()
          reject(err)
        })
        sink.on('finish', () => {
          idle.stop()
          resolve(sink.data())
        })
        source.pipe(sink)
      })
    },
    upload: async (path, data) => {
      const full = sftpPath(cwd, path)
      await new Promise<void>((resolve, reject) => {
        const target = sftp.createWriteStream(full)
        const counter = new PassThrough()
        const idle = idleTimer(ftp.timeoutMs, () => {
          counter.destroy()
          target.destroy()
          reject(timedOut('upload'))
        })
        counter.on('data', idle.touch)
        target.on('error', (err: Error) => {
          idle.stop()
          reject(ftpError(err, signal))
        })
        target.on('close', () => {
          idle.stop()
          resolve()
        })
        Readable.from(chunks(data, 64 * 1024))
          .pipe(counter)
          .pipe(target)
      })
    },
    cd: async (path) => {
      const full = await timed<string>('realpath', (done) => sftp.realpath(sftpPath(cwd, path), done))
      const stats = await timed<ssh2.Stats>('stat', (done) => sftp.stat(full, done))
      if (!stats.isDirectory()) throw new ConnectorError('invalid_query', `${path} isn't a folder`)
      cwd = full
    },
    pwd: async () => cwd,
    isClosed: () => closed,
    close: () => {
      signal.removeEventListener('abort', onAbort)
      conn.end()
    },
  }
}

function* chunks(data: Buffer, size: number): Generator<Buffer> {
  for (let at = 0; at < data.length; at += size) yield data.subarray(at, at + size)
}
