import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createHttpClient, destroyHttpClient, httpRequest } from '../src/http-core'
import { privateOnlyLookup } from '../src/net-guard'
import { exchangeCode } from '../src/oauth'
import { restConfigSchema } from '../src/rest'

// The https rule lets a connected account's credentials go over http to a host that is private by where it resolves,
// on a private-network resource. The check and the connection each look the name up: an answer that changes in
// between (private, then public) must not reach the public address (PR #27 follow-up, 2026-12-03).

// A made-up DNS: `*.rebind.test` answers private the first time, public after; `*.public.test` always public.
// Every other name resolves as usual.
const asked = new Map<string, number>()
vi.mock('node:dns', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:dns')>()
  const lookup = ((host: string, options: unknown, callback: unknown) => {
    const cb = (typeof options === 'function' ? options : callback) as (...args: unknown[]) => void
    const opts = (typeof options === 'object' && options) || {}
    let address: string
    if (host.endsWith('.rebind.test')) {
      const n = (asked.get(host) ?? 0) + 1
      asked.set(host, n)
      address = n === 1 ? '10.0.0.7' : '93.184.216.34'
    } else if (host.endsWith('.public.test')) {
      address = '93.184.216.34'
    } else {
      return (real.lookup as (...args: unknown[]) => void)(host, options, callback)
    }
    if ((opts as { all?: boolean }).all) cb(null, [{ address, family: 4 }])
    else cb(null, address, 4)
  }) as typeof real.lookup
  return { ...real, lookup, default: { ...real, lookup } }
})

const signIn = {
  type: 'oauth2AuthorizationCode',
  authorizeUrl: 'https://login.optiply.com/authorize',
  tokenUrl: 'https://login.optiply.com/oauth/token',
  clientId: 'c',
  tokens: 'perUser',
}
const credentials = { accessToken: async () => 'the-token' } as never

describe('privateOnlyLookup', () => {
  it('lets private addresses through and refuses public ones', async () => {
    const look = (host: string) =>
      new Promise<unknown>((resolve, reject) =>
        privateOnlyLookup(host, { all: true }, (err, address) => (err ? reject(err) : resolve(address))),
      )
    await expect(look('127.0.0.1')).resolves.toEqual([{ address: '127.0.0.1', family: 4 }])
    await expect(look('10.1.2.3')).resolves.toEqual([{ address: '10.1.2.3', family: 4 }])
    await expect(look('8.8.8.8')).rejects.toMatchObject({ code: 'OW_BLOCKED_ADDRESS' })
    await expect(look('api.public.test')).rejects.toThrow(
      /now resolves to a public address \(93\.184\.216\.34\)/,
    )
  })
})

describe("a connected account's token over http to a private host", () => {
  let server: Server
  let port: number
  const seen: (string | undefined)[] = []
  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push(req.headers.authorization)
      res.setHeader('content-type', 'application/json')
      res.end('{"ok":true}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const request = async (baseUrl: string) => {
    const client = createHttpClient(
      restConfigSchema.parse({ baseUrl, auth: signIn, allowPrivateNetwork: true }),
      { headers: {}, values: {} },
    )
    try {
      return await httpRequest(
        client,
        { method: 'GET', url: new URL(`${baseUrl}x`) },
        { signal: AbortSignal.timeout(5_000), credentials },
      )
    } finally {
      await destroyHttpClient(client)
    }
  }

  it('still reaches a name that stays private', async () => {
    const res = await request(`http://localhost:${port}/`)
    expect(res.status).toBe(200)
    expect(seen.at(-1)).toBe('Bearer the-token')
  })

  it('refuses a name that resolves public by the time it connects', async () => {
    const before = seen.length
    await expect(request('http://api.rebind.test/')).rejects.toMatchObject({
      code: 'blocked',
      message: expect.stringMatching(/api\.rebind\.test now resolves to a public address/),
    })
    // Asked twice: the check (private), then the connection (public, refused).
    expect(asked.get('api.rebind.test')).toBe(2)
    expect(seen.length).toBe(before)
  })
})

describe("a connected account's grant over http to a private host", () => {
  it('refuses a token URL that resolves public by the time it connects', async () => {
    const auth = {
      ...signIn,
      tokenUrl: 'http://login.public.test/oauth/token',
      provider: 'custom' as const,
      scope: 'openid',
      authorizeParams: [],
      clientAuth: 'none' as const,
      pkce: true,
    }
    await expect(
      exchangeCode(
        auth,
        undefined,
        { code: 'c', redirectUri: 'https://x/cb', codeVerifier: 'v' },
        {
          signal: AbortSignal.timeout(5_000),
          allowPrivateNetwork: true,
          // The https rule's own lookup says private; the connection's says public.
          lookup: async () => [{ address: '10.0.0.7' }],
        },
      ),
    ).rejects.toMatchObject({
      code: 'blocked',
      message: expect.stringMatching(/login\.public\.test now resolves to a public address/),
    })
  })
})
