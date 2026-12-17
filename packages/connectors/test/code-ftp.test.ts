import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import ssh2 from 'ssh2'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { CodeFtp, type CodeFtpOptions, type CodeFtpSessions } from '../src'
import { sftpPath } from '../src/code-ftp'

async function failure(p: Promise<unknown>) {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(err).toBeDefined()
  return err as Error & { code?: string }
}

const tlsFixture = (name: string) => readFileSync(new URL(`./fixtures/tls/${name}`, import.meta.url), 'utf8')
const FTPS_CERT = tlsFixture('ftps.test.crt')
const FTPS_KEY = tlsFixture('ftps.test.key')
const ftpsContext = tls.createSecureContext({ key: FTPS_KEY, cert: FTPS_CERT })
/** Names only these tests resolve; anything else looking them up (the system resolver) fails. */
const TEST_HOSTS: Record<string, string> = { 'ftps.test': '127.0.0.1', 'other.test': '127.0.0.1' }
const resolveHost: CodeFtpOptions['resolveHost'] = async (host) => {
  const address = TEST_HOSTS[host]
  if (!address) throw new Error(`getaddrinfo ENOTFOUND ${host}`)
  return [{ address, family: 4 }]
}

// A small FTP server: one account, an in-memory folder tree, EPSV (or PASV announcing `pasvHost`), LIST, RETR, STOR,
// and FTPS (AUTH TLS, or implicit TLS from the first byte) with TLS on the data connections after PROT P.

interface FakeFtp {
  port: number
  files: Map<string, Buffer>
  /** Control connections open now, and accepted in all. */
  readonly clients: number
  readonly accepted: number
  /** Every command received (PASS's argument hidden). */
  commands: string[]
  close(): Promise<void>
}

async function startFakeFtp(
  opts: { epsv?: boolean; pasvHost?: string; tls?: 'explicit' | 'implicit'; host?: string } = {},
): Promise<FakeFtp> {
  const host = opts.host ?? '127.0.0.1'
  const files = new Map<string, Buffer>([
    ['/out/stock.xml', Buffer.from('<stock><item sku="A1" qty="5"/></stock>')],
    ['/out/latin.csv', Buffer.from('caf\xe9;1\n', 'latin1')],
    ['/out/big.bin', Buffer.alloc(2048, 7)],
  ])
  const dirs = new Set(['/', '/out', '/in'])
  const commands: string[] = []
  const sockets = new Set<Duplex>()
  const servers = new Set<Server>()
  let clients = 0
  let accepted = 0

  const onControl = (raw: Socket) => {
    sockets.add(raw)
    clients++
    accepted++
    raw.on('close', () => {
      clients--
      sockets.delete(raw)
    })
    raw.on('error', () => {})
    let io: Duplex = raw
    let cwd = '/'
    let user = ''
    let loggedIn = false
    let protectData = opts.tls === 'implicit'
    let data: Promise<Duplex> | undefined
    const reply = (line: string) => io.write(`${line}\r\n`)
    const abs = (p: string) => {
      const joined = p.startsWith('/') ? p : `${cwd === '/' ? '' : cwd}/${p}`
      const parts: string[] = []
      for (const part of joined.split('/')) {
        if (!part || part === '.') continue
        if (part === '..') parts.pop()
        else parts.push(part)
      }
      return `/${parts.join('/')}`
    }
    const openData = (): Promise<number> =>
      new Promise((resolve) => {
        const listener = createServer()
        servers.add(listener)
        data = new Promise<Duplex>((accept) =>
          listener.once('connection', (s) => {
            s.on('error', () => {})
            listener.close()
            servers.delete(listener)
            if (!protectData) return accept(s)
            const secure = new tls.TLSSocket(s, { isServer: true, secureContext: ftpsContext })
            secure.on('error', () => {})
            accept(secure)
          }),
        )
        listener.listen(0, host, () => resolve((listener.address() as AddressInfo).port))
      })

    let buffer = ''
    const onData = async (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let at = buffer.indexOf('\r\n')
      while (at >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 2)
        at = buffer.indexOf('\r\n')
        const [cmd = '', ...rest] = line.split(' ')
        const arg = rest.join(' ')
        commands.push(cmd.toUpperCase() === 'PASS' ? 'PASS ***' : line)
        await handle(cmd.toUpperCase(), arg)
      }
    }
    io.on('data', onData)
    reply('220 fake ftp')

    async function handle(cmd: string, arg: string) {
      if (cmd === 'AUTH' && opts.tls === 'explicit') {
        reply('234 go ahead')
        io.removeListener('data', onData)
        const secure = new tls.TLSSocket(raw, { isServer: true, secureContext: ftpsContext })
        secure.on('error', () => {})
        secure.on('data', onData)
        io = secure
        return
      }
      if (cmd === 'PBSZ') return reply('200 ok')
      if (cmd === 'PROT') {
        protectData = arg === 'P'
        return reply('200 ok')
      }
      if (cmd === 'USER') {
        user = arg
        return reply('331 password please')
      }
      if (cmd === 'PASS') {
        if (user === 'shop' && arg === 's3cret') {
          loggedIn = true
          return reply('230 welcome')
        }
        return reply('530 Login incorrect.')
      }
      if (cmd === 'OPTS' || cmd === 'TYPE' || cmd === 'STRU') return reply('200 ok')
      if (cmd === 'FEAT') return reply('211 End')
      if (cmd === 'QUIT') {
        reply('221 bye')
        return io.end()
      }
      if (!loggedIn) return reply('530 Please login')
      switch (cmd) {
        case 'PWD':
          return reply(`257 "${cwd}" is the current directory`)
        case 'CWD': {
          const target = abs(arg)
          if (!dirs.has(target)) return reply('550 No such directory')
          cwd = target
          return reply('250 ok')
        }
        case 'EPSV': {
          if (opts.epsv === false) return reply('502 not here')
          const port = await openData()
          return reply(`229 Entering Extended Passive Mode (|||${port}|)`)
        }
        case 'PASV': {
          const port = await openData()
          const pasv = (opts.pasvHost ?? '127.0.0.1').replaceAll('.', ',')
          return reply(`227 Entering Passive Mode (${pasv},${port >> 8},${port & 255})`)
        }
        case 'LIST': {
          const path = abs(arg.replace(/^-a\s*/, ''))
          const socket = await data
          reply('150 listing')
          const lines: string[] = []
          for (const d of dirs) {
            if (d !== path && d.startsWith(path) && !d.slice(path.length + 1).includes('/') && d !== '/') {
              lines.push(`drwxr-xr-x 1 owner group 0 Dec 17 10:00 ${d.split('/').pop()}`)
            }
          }
          for (const [name, content] of files) {
            const parent = name.slice(0, name.lastIndexOf('/')) || '/'
            if (parent === path) {
              lines.push(`-rw-r--r-- 1 owner group ${content.length} Dec 17 10:00 ${name.split('/').pop()}`)
            }
          }
          socket?.once('close', () => reply('226 done'))
          socket?.end(lines.map((l) => `${l}\r\n`).join(''))
          return
        }
        case 'RETR': {
          const content = files.get(abs(arg))
          const socket = await data
          if (!content) {
            socket?.destroy()
            return reply('550 No such file')
          }
          reply('150 sending')
          socket?.once('close', () => reply('226 done'))
          socket?.end(content)
          return
        }
        case 'STOR': {
          const path = abs(arg)
          const socket = await data
          reply('150 ready')
          const chunks: Buffer[] = []
          socket?.on('data', (c: Buffer) => chunks.push(c))
          socket?.once('close', () => {
            files.set(path, Buffer.concat(chunks))
            reply('226 stored')
          })
          return
        }
        default:
          return reply('502 not implemented')
      }
    }
  }

  const server: Server =
    opts.tls === 'implicit'
      ? tls.createServer({ key: FTPS_KEY, cert: FTPS_CERT }, (s) => onControl(s as unknown as Socket))
      : createServer(onControl)
  await new Promise<void>((resolve) => server.listen(0, host, resolve))
  return {
    port: (server.address() as AddressInfo).port,
    files,
    get clients() {
      return clients
    },
    get accepted() {
      return accepted
    },
    commands,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy()
        for (const s of servers) s.close()
        server.close(() => resolve())
      }),
  }
}

// A small SFTP server (ssh2): password, keyboard-interactive and key accounts, an in-memory folder tree.

const fixture = (name: string) => readFileSync(new URL(`./fixtures/ssh/${name}`, import.meta.url), 'utf8')
const KEY_PASS = 'fixture pass'

interface FakeSftp {
  port: number
  fingerprint: string
  files: Map<string, Buffer>
  dirs: Set<string>
  readonly clients: number
  /** Ends every connection from the server's side. */
  dropAll(): void
  close(): Promise<void>
}

async function startFakeSftp(opts: { failRealpath?: boolean } = {}): Promise<FakeSftp> {
  const { STATUS_CODE, OPEN_MODE } = ssh2.utils.sftp
  let hostKey = ''
  for (let i = 0; i < 20; i++) {
    hostKey = ssh2.utils.generateKeyPairSync('ed25519').private
    if (!(ssh2.utils.parseKey(hostKey) instanceof Error)) break
  }
  const parsedHost = ssh2.utils.parseKey(hostKey) as ssh2.ParsedKey
  const userKey = ssh2.utils.parseKey(fixture('openssh-rsa-encrypted.pub')) as ssh2.ParsedKey
  const files = new Map<string, Buffer>([
    ['/home/shop/out/avail.xml', Buffer.from('<avail><sku id="P1">12</sku></avail>')],
    ['/home/shop/out/big.bin', Buffer.alloc(4096, 1)],
    // stat says 10 bytes; it holds 4096 (the cap must hold while reading, not only on stat).
    ['/home/shop/liar.bin', Buffer.alloc(4096, 2)],
  ])
  const dirs = new Set(['/', '/home', '/home/shop', '/home/shop/out', '/home/shop/in'])
  const connections = new Set<ssh2.Connection>()
  const MODE_DIR = 0o040755
  const MODE_FILE = 0o100644

  const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    connections.add(client)
    client.on('close', () => connections.delete(client))
    client.on('error', () => {})
    client.on('authentication', (ctx) => {
      if (ctx.username === 'shop' && ctx.method === 'password' && ctx.password === 'pw') return ctx.accept()
      if (ctx.username === 'kbd') {
        // Only keyboard-interactive, as some servers have it.
        if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive'])
        return ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) =>
          answers[0] === 'pw' ? ctx.accept() : ctx.reject(),
        )
      }
      if (
        ctx.username === 'keyed' &&
        ctx.method === 'publickey' &&
        ctx.key.data.equals(userKey.getPublicSSH())
      ) {
        if (!ctx.signature || !ctx.blob) return ctx.accept()
        if (userKey.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) return ctx.accept()
      }
      ctx.reject(['password', 'publickey'])
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          const handles = new Map<
            string,
            { path: string; dir?: boolean; names?: ReturnType<typeof listing>; write?: Buffer[] }
          >()
          let next = 0
          const handle = (state: { path: string; dir?: boolean; write?: Buffer[] }) => {
            const h = Buffer.alloc(4)
            h.writeUInt32BE(next++)
            handles.set(h.toString('hex'), state)
            return h
          }
          const attrs = (path: string) =>
            dirs.has(path)
              ? { mode: MODE_DIR, size: 0, uid: 0, gid: 0, atime: 0, mtime: 1765965600 }
              : {
                  mode: MODE_FILE,
                  size: path.endsWith('liar.bin') ? 10 : (files.get(path)?.length ?? 0),
                  uid: 0,
                  gid: 0,
                  atime: 0,
                  mtime: 1765965600,
                }
          const listing = (dir: string) => {
            const prefix = dir === '/' ? '/' : `${dir}/`
            return [...dirs, ...files.keys()]
              .filter((p) => p !== dir && p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
              .map((p) => ({ filename: p.slice(prefix.length), longname: '', attrs: attrs(p) }))
          }
          const norm = (p: string) => {
            const parts: string[] = []
            for (const part of (p.startsWith('/') ? p : `/home/shop/${p}`).split('/')) {
              if (!part || part === '.') continue
              if (part === '..') parts.pop()
              else parts.push(part)
            }
            return `/${parts.join('/')}`
          }
          sftp.on('REALPATH', (id, path) => {
            if (opts.failRealpath) return sftp.status(id, STATUS_CODE.FAILURE)
            sftp.name(id, [{ filename: norm(path), longname: '', attrs: attrs(norm(path)) }])
          })
          const stat = (id: number, path: string) => {
            if (path === '/home/shop/hang') return // never answers
            if (!dirs.has(path) && !files.has(path)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
            sftp.attrs(id, attrs(path))
          }
          sftp.on('STAT', stat)
          sftp.on('LSTAT', stat)
          sftp.on('OPENDIR', (id, path) => {
            if (!dirs.has(path)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
            sftp.handle(id, handle({ path, dir: true }))
          })
          sftp.on('READDIR', (id, h) => {
            const state = handles.get(h.toString('hex'))
            if (!state?.dir) return sftp.status(id, STATUS_CODE.FAILURE)
            state.names ??= listing(state.path)
            // Batches of 50, as real servers page large folders.
            const batch = state.names.splice(0, 50)
            if (!batch.length) return sftp.status(id, STATUS_CODE.EOF)
            sftp.name(id, batch)
          })
          sftp.on('OPEN', (id, path, flags) => {
            if (flags & OPEN_MODE.WRITE) return sftp.handle(id, handle({ path, write: [] }))
            if (!files.has(path)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
            sftp.handle(id, handle({ path }))
          })
          sftp.on('READ', (id, h, offset, length) => {
            const state = handles.get(h.toString('hex'))
            const content = state && files.get(state.path)
            if (!content) return sftp.status(id, STATUS_CODE.FAILURE)
            if (offset >= content.length) return sftp.status(id, STATUS_CODE.EOF)
            sftp.data(id, content.subarray(offset, Math.min(content.length, offset + length)))
          })
          sftp.on('WRITE', (id, h, _offset, data) => {
            handles.get(h.toString('hex'))?.write?.push(Buffer.from(data))
            sftp.status(id, STATUS_CODE.OK)
          })
          sftp.on('FSTAT', (id, h) => {
            const state = handles.get(h.toString('hex'))
            if (!state) return sftp.status(id, STATUS_CODE.FAILURE)
            sftp.attrs(id, attrs(state.path))
          })
          sftp.on('CLOSE', (id, h) => {
            const key = h.toString('hex')
            const state = handles.get(key)
            if (state?.write) files.set(state.path, Buffer.concat(state.write))
            handles.delete(key)
            sftp.status(id, STATUS_CODE.OK)
          })
        })
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    fingerprint: `SHA256:${createHash('sha256').update(parsedHost.getPublicSSH()).digest('base64').replace(/=+$/, '')}`,
    files,
    dirs,
    get clients() {
      return connections.size
    },
    dropAll: () => {
      for (const c of connections) c.end()
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of connections) c.end()
        server.close(() => resolve())
      }),
  }
}

const local = new CodeFtp({ allowPrivateNetwork: true, maxFileBytes: 1024, timeoutMs: 5000, resolveHost })
const guarded = new CodeFtp({ timeoutMs: 5000 })
let sessions: CodeFtpSessions[] = []
const open = (ftp = local, signal = new AbortController().signal) => {
  const s = ftp.sessions(signal)
  sessions.push(s)
  return s
}
afterEach(() => {
  for (const s of sessions) s.closeAll()
  sessions = []
})

describe('CodeFtp: FTP', () => {
  let server: FakeFtp
  beforeAll(async () => {
    server = await startFakeFtp()
  })
  afterAll(() => server.close())
  const login = () => ({ host: '127.0.0.1', port: server.port, user: 'shop', password: 's3cret' })

  it('connects, lists, downloads, uploads, changes folder', async () => {
    const s = open()
    const conn = (await s.call('connect', [login()])) as {
      id: string
      protocol: string
      hostFingerprint: null
    }
    expect(conn).toMatchObject({ protocol: 'ftp', hostFingerprint: null })
    const list = (await s.call('list', [conn.id, '/out'])) as { name: string; type: string; size: number }[]
    expect(list.map((e) => [e.name, e.type, e.size])).toEqual(
      expect.arrayContaining([
        ['stock.xml', 'file', 39],
        ['big.bin', 'file', 2048],
      ]),
    )
    expect(await s.call('download', [conn.id, '/out/stock.xml'])).toBe(
      '<stock><item sku="A1" qty="5"/></stock>',
    )
    expect(await s.call('download', [conn.id, '/out/latin.csv', 'latin1'])).toBe('café;1\n')
    expect(await s.call('download', [conn.id, '/out/stock.xml', 'base64'])).toBe(
      Buffer.from('<stock><item sku="A1" qty="5"/></stock>').toString('base64'),
    )
    await s.call('cd', [conn.id, '/in'])
    expect(await s.call('pwd', [conn.id])).toBe('/in')
    expect(await s.call('upload', [conn.id, 'order-1.xml', '<order id="1"/>'])).toEqual({ size: 15 })
    expect(server.files.get('/in/order-1.xml')?.toString()).toBe('<order id="1"/>')
    // Calls made together take turns on the one control connection.
    const both = await Promise.all([
      s.call('download', [conn.id, '/out/stock.xml']),
      s.call('list', [conn.id, '/out']),
    ])
    expect(both[0]).toContain('<stock>')
    await s.call('close', [conn.id])
    await expect(s.call('pwd', [conn.id])).rejects.toThrow('This connection is closed')
    // Closing twice is fine.
    await s.call('close', [conn.id])
  })

  it('says why a login fails', async () => {
    const err = await failure(open().call('connect', [{ ...login(), password: 'wrong' }]))
    expect(err.message).toMatch(/Can't connect to 127\.0\.0\.1: .*530 Login incorrect/)
  })

  it('refuses private addresses unless allowed', async () => {
    const err = await failure(open(guarded).call('connect', [login()]))
    expect(err).toMatchObject({ code: 'blocked', message: '127.0.0.1 is a private address' })
    const named = await failure(open(guarded).call('connect', [{ ...login(), host: 'localhost' }]))
    expect(named).toMatchObject({ code: 'blocked' })
    expect(named.message).toMatch(/localhost resolves to a private address/)
    const meta = await failure(open(guarded).call('connect', [{ ...login(), host: '169.254.169.254' }]))
    expect(meta).toMatchObject({ code: 'blocked' })
    const v6 = await failure(open(guarded).call('connect', [{ ...login(), host: '[::ffff:127.0.0.1]' }]))
    expect(v6).toMatchObject({ code: 'blocked' })
  })

  it('caps downloads and uploads, and a cut-off download frees its connection', async () => {
    const ftp = new CodeFtp({
      allowPrivateNetwork: true,
      maxFileBytes: 1024,
      maxConnections: 1,
      timeoutMs: 5000,
    })
    const s = open(ftp)
    const { id } = (await s.call('connect', [login()])) as { id: string }
    const err = await failure(s.call('download', [id, '/out/big.bin']))
    expect(err).toMatchObject({ code: 'too_large', message: 'The file is larger than 0 MB' })
    // The transfer was cut off, so the connection was closed: its place is free again.
    await expect(s.call('pwd', [id])).rejects.toThrow('This connection is closed')
    const again = (await s.call('connect', [login()])) as { id: string }
    const up = await failure(s.call('upload', [again.id, '/in/x.bin', 'x'.repeat(2000)]))
    expect(up).toMatchObject({ code: 'too_large' })
    expect(ftp.inUse).toEqual({ connections: 1, bytesInFlight: 0 })
    s.closeAll()
    expect(ftp.inUse).toEqual({ connections: 0, bytesInFlight: 0 })
  })

  it('refuses paths with line breaks itself, before anything is sent', async () => {
    const s = open()
    const { id } = (await s.call('connect', [login()])) as { id: string }
    const sent = server.commands.length
    const err = await failure(s.call('download', [id, 'stock.xml\r\nDELE /out/stock.xml']))
    expect(err).toMatchObject({ code: 'invalid_query' })
    expect(err.message).toMatch(/can't hold control characters/)
    expect(server.commands.length).toBe(sent)
  })

  it('checks connect options', async () => {
    const s = open()
    await expect(s.call('connect', ['ftp://x'])).rejects.toThrow(/takes an object/)
    await expect(s.call('connect', [{ host: 'ftp.example.com/dir' }])).rejects.toThrow(/host must be/)
    await expect(s.call('connect', [{ host: 'x', port: 70000 }])).rejects.toThrow(/port must be/)
    await expect(s.call('connect', [{ host: 'x', protocol: 'ftps' }])).rejects.toThrow(/protocol must be/)
    await expect(s.call('connect', [{ host: 'x', privateKey: 'k' }])).rejects.toThrow(/for protocol: 'sftp'/)
  })

  it('refuses content the encoding would change, and checks the encoding before transferring', async () => {
    const s = open()
    const { id } = (await s.call('connect', [login()])) as { id: string }
    await expect(s.call('upload', [id, '/in/a.bin', 'not base64!', 'base64'])).rejects.toThrow(
      "The content isn't valid base64",
    )
    await expect(s.call('upload', [id, '/in/a.csv', 'price;€5', 'latin1'])).rejects.toThrow(
      /character latin1 can't hold \("€"\)/,
    )
    await expect(s.call('upload', [id, '/in/a.txt', 'bad \uD800 text'])).rejects.toThrow(
      /lone UTF-16 surrogate/,
    )
    // Base64 with line breaks (as mail and many tools write it) is fine.
    await s.call('upload', [id, '/in/ok.bin', 'AAEC\nAwQF', 'base64'])
    expect(server.files.get('/in/ok.bin')).toEqual(Buffer.from([0, 1, 2, 3, 4, 5]))
    const sent = server.commands.length
    await expect(s.call('download', [id, '/out/stock.xml', 'hex'])).rejects.toThrow(/encoding must be/)
    expect(server.commands.length).toBe(sent)
  })

  it('caps listings by size and by entries', async () => {
    for (let i = 0; i < 60; i++)
      server.files.set(`/many/file-${String(i).padStart(3, '0')}.txt`, Buffer.from('x'))
    const bySize = new CodeFtp({ allowPrivateNetwork: true, maxListingBytes: 1000, timeoutMs: 5000 })
    const s = open(bySize)
    const { id } = (await s.call('connect', [login()])) as { id: string }
    await expect(s.call('list', [id, '/many'])).rejects.toMatchObject({
      code: 'too_large',
      message: expect.stringContaining('folder listing is too large'),
    })
    const byCount = new CodeFtp({ allowPrivateNetwork: true, maxListEntries: 10, timeoutMs: 5000 })
    const c = open(byCount)
    const other = (await c.call('connect', [login()])) as { id: string }
    await expect(c.call('list', [other.id, '/many'])).rejects.toThrow(/over 10 entries/)
    expect(((await c.call('list', [other.id, '/out'])) as unknown[]).length).toBe(3)
  })

  it('limits connections opened in parallel, per run of code', async () => {
    await expect.poll(() => server.clients).toBe(0)
    const ftp = new CodeFtp({ allowPrivateNetwork: true, maxConnections: 2, timeoutMs: 5000 })
    const s = open(ftp)
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => s.call('connect', [login()])))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2)
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    expect(refused).toHaveLength(3)
    for (const r of refused) expect(r.reason.message).toMatch(/At most 2 FTP connections/)
    expect(server.clients).toBe(2)
    expect(ftp.inUse.connections).toBe(2)
  })

  it('limits connections and bytes in flight across the process', async () => {
    const ftp = new CodeFtp({
      allowPrivateNetwork: true,
      maxProcessConnections: 2,
      maxBytesInFlight: 100,
      maxFileBytes: 4096,
      timeoutMs: 5000,
    })
    const a = open(ftp)
    const b = open(ftp)
    const one = (await a.call('connect', [login()])) as { id: string }
    await b.call('connect', [login()])
    await expect(a.call('connect', [login()])).rejects.toThrow(/2 FTP connections open, its limit/)
    b.closeAll()
    await a.call('connect', [login()])
    expect(await a.call('download', [one.id, '/out/stock.xml'])).toContain('<stock>')
    await expect(a.call('download', [one.id, '/out/big.bin'])).rejects.toThrow(/hold at most 0 MB at once/)
    await expect(a.call('upload', [`${Number(one.id) + 1}`, '/in/x', 'x'.repeat(200)])).rejects.toMatchObject(
      {
        code: 'too_large',
      },
    )
    expect(ftp.inUse.bytesInFlight).toBe(0)
  })

  it('closes everything when the code ends, and never connects when cancelled during the lookup', async () => {
    const ftp = new CodeFtp({
      allowPrivateNetwork: true,
      timeoutMs: 5000,
      resolveHost: (host) =>
        host === 'slow.test'
          ? new Promise((resolve) => setTimeout(() => resolve([{ address: '127.0.0.1', family: 4 }]), 200))
          : resolveHost(host),
    })
    await expect.poll(() => server.clients).toBe(0)
    const stop = new AbortController()
    const s = open(ftp, stop.signal)
    await s.call('connect', [login()])
    expect(server.clients).toBe(1)
    const accepted = server.accepted
    const slow = s.call('connect', [{ ...login(), host: 'slow.test' }])
    stop.abort()
    await expect(slow).rejects.toMatchObject({ code: 'aborted' })
    await expect(s.call('connect', [login()])).rejects.toMatchObject({ code: 'aborted' })
    await expect.poll(() => server.clients).toBe(0)
    await new Promise((r) => setTimeout(r, 300))
    expect(server.accepted).toBe(accepted)
    expect(ftp.inUse.connections).toBe(0)
  })
})

describe('CodeFtp: FTP data connections', () => {
  it('uses PASV when EPSV is refused, on the control address', async () => {
    const server = await startFakeFtp({ epsv: false })
    try {
      const s = open()
      const { id } = (await s.call('connect', [
        { host: '127.0.0.1', port: server.port, user: 'shop', password: 's3cret' },
      ])) as { id: string }
      expect(await s.call('download', [id, '/out/stock.xml'])).toContain('<stock>')
    } finally {
      await server.close()
    }
  })

  it('refuses a PASV answer naming another host (an internal address, say)', async () => {
    const server = await startFakeFtp({ epsv: false, pasvHost: '10.0.0.5' })
    try {
      const s = open()
      const { id } = (await s.call('connect', [
        { host: '127.0.0.1', port: server.port, user: 'shop', password: 's3cret' },
      ])) as { id: string }
      const err = await failure(s.call('download', [id, '/out/stock.xml']))
      expect(err.message).toMatch(/PASV returned another host \(10\.0\.0\.5\)/)
    } finally {
      await server.close()
    }
  })
})

describe('CodeFtp: FTPS', () => {
  const defaultCas = tls.getCACertificates('default')
  let explicit: FakeFtp
  let implicit: FakeFtp
  beforeAll(async () => {
    tls.setDefaultCACertificates([...defaultCas, FTPS_CERT])
    explicit = await startFakeFtp({ tls: 'explicit' })
    implicit = await startFakeFtp({ tls: 'implicit' })
  })
  afterAll(async () => {
    tls.setDefaultCACertificates(defaultCas)
    await explicit.close()
    await implicit.close()
  })
  const login = (port: number, host = 'ftps.test') => ({ host, port, user: 'shop', password: 's3cret' })

  // ftps.test resolves only through the CodeFtp's own lookup: anything connecting by name (a second lookup through
  // the system resolver, which DNS rebinding would exploit) fails with ENOTFOUND.
  for (const mode of ['explicit', 'implicit'] as const) {
    it(`${mode} TLS: connects to the checked address, checks the certificate against the name, protects data`, async () => {
      const server = mode === 'explicit' ? explicit : implicit
      const s = open()
      const { id } = (await s.call('connect', [
        { ...login(server.port), secure: mode === 'explicit' ? true : 'implicit' },
      ])) as { id: string }
      expect(await s.call('download', [id, '/out/stock.xml'])).toContain('<stock>')
      await s.call('upload', [id, `/in/${mode}.xml`, '<order/>'])
      expect(server.files.get(`/in/${mode}.xml`)?.toString()).toBe('<order/>')
      expect(server.commands).toEqual(expect.arrayContaining(['PROT P']))
    })

    it(`${mode} TLS: refuses a certificate for another name`, async () => {
      const server = mode === 'explicit' ? explicit : implicit
      const err = await failure(
        open().call('connect', [
          { ...login(server.port, 'other.test'), secure: mode === 'explicit' ? true : 'implicit' },
        ]),
      )
      expect(err.message).toMatch(/other\.test/)
      expect(err.message).toMatch(/altnames|certificate/i)
    })
  }

  it('connects to an IPv6 address written in brackets', async (ctx) => {
    let server: FakeFtp
    try {
      server = await startFakeFtp({ tls: 'explicit', host: '::1' })
    } catch {
      return ctx.skip() // no IPv6 loopback here
    }
    try {
      const s = open()
      const { id } = (await s.call('connect', [{ ...login(server.port, '[::1]'), secure: true }])) as {
        id: string
      }
      expect(await s.call('download', [id, '/out/stock.xml'])).toContain('<stock>')
    } finally {
      await server.close()
    }
  })
})

describe('CodeFtp: SFTP', () => {
  let server: FakeSftp
  beforeAll(async () => {
    server = await startFakeSftp()
  })
  afterAll(() => server.close())
  const login = () => ({
    protocol: 'sftp',
    host: '127.0.0.1',
    port: server.port,
    username: 'shop',
    password: 'pw',
  })

  it('signs in with a password, lists, downloads, uploads, changes folder', async () => {
    const s = open()
    const conn = (await s.call('connect', [login()])) as {
      id: string
      protocol: string
      hostFingerprint: string
    }
    expect(conn).toMatchObject({ protocol: 'sftp', hostFingerprint: server.fingerprint })
    expect(await s.call('pwd', [conn.id])).toBe('/home/shop')
    const list = (await s.call('list', [conn.id, 'out'])) as {
      name: string
      type: string
      modifiedAt: string
    }[]
    expect(list.map((e) => [e.name, e.type]).sort()).toEqual([
      ['avail.xml', 'file'],
      ['big.bin', 'file'],
    ])
    expect(list[0]?.modifiedAt).toBe(new Date(1765965600 * 1000).toISOString())
    await s.call('cd', [conn.id, 'out'])
    expect(await s.call('pwd', [conn.id])).toBe('/home/shop/out')
    expect(await s.call('download', [conn.id, 'avail.xml'])).toBe('<avail><sku id="P1">12</sku></avail>')
    expect(await s.call('upload', [conn.id, '../in/confirm.xml', '<ok/>'])).toEqual({ size: 5 })
    expect(server.files.get('/home/shop/in/confirm.xml')?.toString()).toBe('<ok/>')
    await expect(s.call('cd', [conn.id, 'avail.xml'])).rejects.toThrow(/isn't a folder/)
  })

  it('signs in with an encrypted private key', async () => {
    const s = open()
    const conn = (await s.call('connect', [
      {
        protocol: 'sftp',
        host: '127.0.0.1',
        port: server.port,
        username: 'keyed',
        privateKey: fixture('openssh-rsa-encrypted'),
        passphrase: KEY_PASS,
      },
    ])) as { id: string }
    expect(await s.call('download', [conn.id, '/home/shop/out/avail.xml'])).toContain('<avail>')
    const err = await failure(
      open().call('connect', [
        {
          protocol: 'sftp',
          host: '127.0.0.1',
          port: server.port,
          username: 'keyed',
          privateKey: fixture('openssh-rsa-encrypted'),
        },
      ]),
    )
    expect(err.message).toMatch(/^privateKey: /)
  })

  it('signs in with the password through keyboard-interactive when that is all the server offers', async () => {
    const s = open()
    const conn = (await s.call('connect', [{ ...login(), username: 'kbd' }])) as { id: string }
    expect(await s.call('pwd', [conn.id])).toBe('/home/shop')
    await expect(open().call('connect', [{ ...login(), username: 'kbd', password: 'nope' }])).rejects.toThrow(
      /Can't connect/,
    )
  })

  it('checks the host key when a fingerprint is given', async () => {
    const ok = open()
    await ok.call('connect', [{ ...login(), hostFingerprint: server.fingerprint }])
    const err = await failure(
      open().call('connect', [
        { ...login(), hostFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
      ]),
    )
    expect(err.message).toContain(`host key is ${server.fingerprint}`)
  })

  it('caps downloads, also when the server says a file is smaller than it is', async () => {
    const ftp = new CodeFtp({
      allowPrivateNetwork: true,
      maxFileBytes: 1024,
      maxBytesInFlight: 1024 * 1024,
      timeoutMs: 5000,
    })
    const s = open(ftp)
    const { id } = (await s.call('connect', [login()])) as { id: string }
    await expect(s.call('download', [id, 'out/big.bin'])).rejects.toMatchObject({ code: 'too_large' })
    await expect(s.call('download', [id, 'liar.bin'])).rejects.toMatchObject({ code: 'too_large' })
    expect(ftp.inUse.bytesInFlight).toBe(0)
    // The SFTP connection itself is fine after a refused file.
    expect(await s.call('download', [id, 'out/avail.xml'])).toContain('<avail>')
  })

  it('reads listings in pages, and caps them', async () => {
    server.dirs.add('/home/shop/many')
    for (let i = 0; i < 120; i++)
      server.files.set(`/home/shop/many/f${String(i).padStart(3, '0')}`, Buffer.from('x'))
    const s = open()
    const { id } = (await s.call('connect', [login()])) as { id: string }
    expect(((await s.call('list', [id, 'many'])) as unknown[]).length).toBe(120)
    const capped = new CodeFtp({ allowPrivateNetwork: true, maxListEntries: 100, timeoutMs: 5000 })
    const c = open(capped)
    const other = (await c.call('connect', [login()])) as { id: string }
    await expect(c.call('list', [other.id, 'many'])).rejects.toThrow(/over 100 entries/)
    // The folder handle was closed and the connection still works.
    expect(await c.call('pwd', [other.id])).toBe('/home/shop')
  })

  it('times out an operation the server never answers, and frees the connection', async () => {
    const ftp = new CodeFtp({ allowPrivateNetwork: true, timeoutMs: 400 })
    const s = open(ftp)
    const { id } = (await s.call('connect', [login()])) as { id: string }
    const started = Date.now()
    await expect(s.call('download', [id, 'hang'])).rejects.toMatchObject({
      code: 'timeout',
      message: expect.stringContaining('SFTP stat got no answer'),
    })
    expect(Date.now() - started).toBeLessThan(3000)
    await expect.poll(() => ftp.inUse.connections).toBe(0)
    await expect(s.call('pwd', [id])).rejects.toThrow('This connection is closed')
  })

  it('frees a connection the server closes', async () => {
    const ftp = new CodeFtp({ allowPrivateNetwork: true, timeoutMs: 5000 })
    const s = open(ftp)
    const { id } = (await s.call('connect', [login()])) as { id: string }
    expect(ftp.inUse.connections).toBe(1)
    server.dropAll()
    await expect.poll(() => ftp.inUse.connections).toBe(0)
    await expect(s.call('pwd', [id])).rejects.toThrow('This connection is closed')
  })

  it('refuses private addresses unless allowed, and needs a password or key', async () => {
    await expect(open(guarded).call('connect', [login()])).rejects.toMatchObject({ code: 'blocked' })
    await expect(
      open().call('connect', [{ protocol: 'sftp', host: '127.0.0.1', port: server.port, username: 'shop' }]),
    ).rejects.toThrow(/needs a password or a privateKey/)
  })
})

describe('CodeFtp: SFTP setup failures', () => {
  it('closes the connection when the starting folder can’t be read', async () => {
    const server = await startFakeSftp({ failRealpath: true })
    try {
      const ftp = new CodeFtp({ allowPrivateNetwork: true, timeoutMs: 5000 })
      const err = await failure(
        open(ftp).call('connect', [
          { protocol: 'sftp', host: '127.0.0.1', port: server.port, username: 'shop', password: 'pw' },
        ]),
      )
      expect(err.message).toMatch(/Can't connect to 127\.0\.0\.1/)
      expect(ftp.inUse.connections).toBe(0)
      await expect.poll(() => server.clients).toBe(0)
    } finally {
      await server.close()
    }
  })
})

describe('sftpPath', () => {
  it('joins relative paths to the connection folder, never to this process’s own', () => {
    expect(sftpPath('/home/shop', 'out/a.xml')).toBe('/home/shop/out/a.xml')
    expect(sftpPath('/home/shop', '../x')).toBe('/home/x')
    expect(sftpPath('/home/shop', '/abs/y')).toBe('/abs/y')
    expect(sftpPath('/home/shop', '')).toBe('/home/shop')
    expect(sftpPath('C:/Users/shop', 'out/a.xml')).toBe('C:/Users/shop/out/a.xml')
    expect(sftpPath('C:/Users/shop', 'D:/in/b.xml')).toBe('D:/in/b.xml')
    expect(sftpPath('home', 'out')).toBe('home/out')
  })
})
