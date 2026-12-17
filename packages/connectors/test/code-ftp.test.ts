import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net'
import ssh2 from 'ssh2'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { CodeFtp, type CodeFtpSessions } from '../src'

async function failure(p: Promise<unknown>) {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(err).toBeDefined()
  return err as Error & { code?: string }
}

// A small FTP server: one account, an in-memory folder tree, EPSV (or PASV announcing `pasvHost`), LIST, RETR, STOR.

interface FakeFtp {
  port: number
  files: Map<string, Buffer>
  /** Control connections open now. */
  readonly clients: number
  /** Every command received (PASS's argument hidden). */
  commands: string[]
  close(): Promise<void>
}

async function startFakeFtp(opts: { epsv?: boolean; pasvHost?: string } = {}): Promise<FakeFtp> {
  const files = new Map<string, Buffer>([
    ['/out/stock.xml', Buffer.from('<stock><item sku="A1" qty="5"/></stock>')],
    ['/out/latin.csv', Buffer.from('caf\xe9;1\n', 'latin1')],
    ['/out/big.bin', Buffer.alloc(2048, 7)],
  ])
  const dirs = new Set(['/', '/out', '/in'])
  const commands: string[] = []
  const sockets = new Set<Socket>()
  const servers = new Set<Server>()
  let clients = 0

  const server = createServer((control) => {
    sockets.add(control)
    clients++
    control.on('close', () => {
      clients--
      sockets.delete(control)
    })
    control.on('error', () => {})
    let cwd = '/'
    let user = ''
    let loggedIn = false
    let data: Promise<Socket> | undefined
    const reply = (line: string) => control.write(`${line}\r\n`)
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
        data = new Promise<Socket>((accept) =>
          listener.once('connection', (s) => {
            s.on('error', () => {})
            listener.close()
            servers.delete(listener)
            accept(s)
          }),
        )
        listener.listen(0, '127.0.0.1', () => resolve((listener.address() as AddressInfo).port))
      })

    reply('220 fake ftp')
    let buffer = ''
    control.on('data', async (chunk) => {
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
    })

    async function handle(cmd: string, arg: string) {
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
        return control.end()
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
          const host = (opts.pasvHost ?? '127.0.0.1').replaceAll('.', ',')
          return reply(`227 Entering Passive Mode (${host},${port >> 8},${port & 255})`)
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
          socket?.end(lines.map((l) => `${l}\r\n`).join(''))
          socket?.once('close', () => reply('226 done'))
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
          socket?.end(content)
          socket?.once('close', () => reply('226 done'))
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
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    files,
    get clients() {
      return clients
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

// A small SFTP server (ssh2): a password account and a key account, an in-memory folder tree.

const fixture = (name: string) => readFileSync(new URL(`./fixtures/ssh/${name}`, import.meta.url), 'utf8')
const KEY_PASS = 'fixture pass'

interface FakeSftp {
  port: number
  fingerprint: string
  files: Map<string, Buffer>
  close(): Promise<void>
}

async function startFakeSftp(): Promise<FakeSftp> {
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
            { path: string; dir?: boolean; listed?: boolean; write?: Buffer[] }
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
                  size: files.get(path)?.length ?? 0,
                  uid: 0,
                  gid: 0,
                  atime: 0,
                  mtime: 1765965600,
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
            sftp.name(id, [{ filename: norm(path), longname: '', attrs: attrs(norm(path)) }])
          })
          const stat = (id: number, path: string) => {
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
            if (state.listed) return sftp.status(id, STATUS_CODE.EOF)
            state.listed = true
            const prefix = state.path === '/' ? '/' : `${state.path}/`
            const names = [...dirs, ...files.keys()]
              .filter(
                (p) => p !== state.path && p.startsWith(prefix) && !p.slice(prefix.length).includes('/'),
              )
              .map((p) => ({ filename: p.slice(prefix.length), longname: '', attrs: attrs(p) }))
            sftp.name(id, names)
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
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of connections) c.end()
        server.close(() => resolve())
      }),
  }
}

const local = new CodeFtp({ allowPrivateNetwork: true, maxFileBytes: 1024, timeoutMs: 5000 })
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
  })

  it('caps downloads and uploads', async () => {
    const s = open()
    const { id } = (await s.call('connect', [login()])) as { id: string }
    const err = await failure(s.call('download', [id, '/out/big.bin']))
    expect(err).toMatchObject({ code: 'too_large' })
    const up = await failure(s.call('upload', [id, '/in/x.bin', 'x'.repeat(2000)]))
    expect(up).toMatchObject({ code: 'too_large' })
  })

  it('refuses paths with line breaks (a second FTP command)', async () => {
    const s = open()
    const { id } = (await s.call('connect', [login()])) as { id: string }
    const err = await failure(s.call('download', [id, 'stock.xml\r\nDELE /out/stock.xml']))
    expect(err.message).toMatch(/control characters/)
    expect(server.files.has('/out/stock.xml')).toBe(true)
  })

  it('checks connect options', async () => {
    const s = open()
    await expect(s.call('connect', ['ftp://x'])).rejects.toThrow(/takes an object/)
    await expect(s.call('connect', [{ host: 'ftp.example.com/dir' }])).rejects.toThrow(/host must be/)
    await expect(s.call('connect', [{ host: 'x', port: 70000 }])).rejects.toThrow(/port must be/)
    await expect(s.call('connect', [{ host: 'x', protocol: 'ftps' }])).rejects.toThrow(/protocol must be/)
    await expect(s.call('connect', [{ host: 'x', privateKey: 'k' }])).rejects.toThrow(/for protocol: 'sftp'/)
  })

  it('limits open connections, and closes them all when the code ends', async () => {
    const ftp = new CodeFtp({ allowPrivateNetwork: true, maxConnections: 2, timeoutMs: 5000 })
    const stop = new AbortController()
    const s = open(ftp, stop.signal)
    // The earlier tests' connections, closed after each, are gone first.
    await expect.poll(() => server.clients).toBe(0)
    const before = 0
    await s.call('connect', [login()])
    await s.call('connect', [login()])
    await expect(s.call('connect', [login()])).rejects.toThrow(/At most 2 FTP connections/)
    expect(server.clients).toBe(before + 2)
    stop.abort()
    await expect(s.call('connect', [login()])).rejects.toMatchObject({ code: 'aborted' })
    await expect.poll(() => server.clients).toBe(before)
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

  it('caps downloads', async () => {
    const s = open()
    const { id } = (await s.call('connect', [login()])) as { id: string }
    await expect(s.call('download', [id, 'out/big.bin'])).rejects.toMatchObject({ code: 'too_large' })
  })

  it('refuses private addresses unless allowed, and needs a password or key', async () => {
    await expect(open(guarded).call('connect', [login()])).rejects.toMatchObject({ code: 'blocked' })
    await expect(
      open().call('connect', [{ protocol: 'sftp', host: '127.0.0.1', port: server.port, username: 'shop' }]),
    ).rejects.toThrow(/needs a password or a privateKey/)
  })
})
