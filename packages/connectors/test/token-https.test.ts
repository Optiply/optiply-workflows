import { describe, expect, it } from 'vitest'
import { checkTokenScheme, createHttpClient, destroyHttpClient, httpRequest } from '../src/http-core'
import { exchangeCode, refreshAccessToken, revokeToken } from '../src/oauth'
import { restConfigSchema } from '../src/rest'

// A connected account's token (OAuth sign-in) goes only over https, even to an allowed host a query names with
// http:// (security review, 2026-12-02).

const signIn = {
  type: 'oauth2AuthorizationCode',
  authorizeUrl: 'https://login.optiply.com/authorize',
  tokenUrl: 'https://login.optiply.com/oauth/token',
  clientId: 'c',
  tokens: 'perUser',
}
const client = (config: Record<string, unknown>) => ({
  config: restConfigSchema.parse({ baseUrl: 'https://api.optiply.com/v1/', ...config }),
  anyPublicHost: false,
  privateHosts: [],
})

describe("a connected account's token", () => {
  it('only goes over https', async () => {
    const c = client({ auth: signIn })
    await expect(checkTokenScheme(c, new URL('https://api.optiply.com/v1/webshops'))).resolves.toBe(false)
    await expect(checkTokenScheme(c, new URL('http://api.optiply.com/v1/webshops'))).rejects.toThrow(
      /only sent over https/,
    )
  })

  it('may use http to a host that is private by where it resolves, on a private-network resource', async () => {
    const c = client({ auth: signIn, baseUrl: 'http://127.0.0.1:8080/', allowPrivateNetwork: true })
    // A made-up DNS: names resolve where the test says.
    const dns: Record<string, string[]> = {
      'internal-api': ['172.18.0.5'],
      'host.docker.internal': ['192.168.65.254'],
      ai: ['209.59.119.34'],
      'mixed.lan': ['10.0.0.2', '8.8.8.8'],
      'nat64.internal': ['64:ff9b::808:808'],
      'v6.internal': ['fd00::5'],
    }
    const lookup = async (host: string) => {
      const found = dns[host]
      if (!found) throw new Error('ENOTFOUND')
      return found.map((address) => ({ address }))
    }
    const check = (url: string) => checkTokenScheme(c, new URL(url), { lookup })
    for (const url of [
      'http://127.0.0.1:8080/x',
      'http://10.1.2.3/x',
      'http://[fd00::1]/x',
      'http://internal-api:8080/x',
      'http://host.docker.internal:3001/x',
      'http://v6.internal/x',
    ]) {
      // Let through as private: the request then connects to private addresses only.
      await expect(check(url), url).resolves.toBe(true)
    }
    // A name says nothing: a one-label name on a public address, one address public, NAT64, or nowhere.
    for (const url of [
      'http://ai/x',
      'http://mixed.lan/x',
      'http://nat64.internal/x',
      'http://8.8.8.8/x',
      'http://[64:ff9b::808:808]/x',
    ]) {
      await expect(check(url), url).rejects.toThrow(/only sent over https/)
    }
  })

  it("says a name that doesn't resolve can't be reached, not that it needs https", async () => {
    const c = client({ auth: signIn, baseUrl: 'http://127.0.0.1:8080/', allowPrivateNetwork: true })
    const notFound = async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND keycloak'), { code: 'ENOTFOUND' })
    }
    const refused = checkTokenScheme(c, new URL('http://keycloak:8080/x'), { lookup: notFound })
    await expect(refused).rejects.toThrow(/Could not reach keycloak:8080: getaddrinfo ENOTFOUND keycloak/)
    await expect(refused).rejects.toMatchObject({ code: 'connection', details: { code: 'ENOTFOUND' } })
  })

  it('never leaves a lookup unhandled when the query was already cancelled (it would crash the process)', async () => {
    const c = client({ auth: signIn, baseUrl: 'http://127.0.0.1:8080/', allowPrivateNetwork: true })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      let started = 0
      const failsLater = () => {
        started++
        return new Promise<{ address: string }[]>((_, reject) =>
          setTimeout(
            () => reject(Object.assign(new Error('getaddrinfo ENOTFOUND keycloak'), { code: 'ENOTFOUND' })),
            5,
          ),
        )
      }
      const cancelled = AbortSignal.abort(new Error('the query was cancelled'))
      await expect(
        checkTokenScheme(c, new URL('http://keycloak:8080/x'), { lookup: failsLater, signal: cancelled }),
      ).rejects.toThrow('the query was cancelled')
      // No lookup started for a request already cancelled.
      expect(started).toBe(0)
      // Cancelled while the lookup runs, which then fails: the cancel wins, the failure is handled.
      const controller = new AbortController()
      const waiting = checkTokenScheme(c, new URL('http://keycloak:8080/x'), {
        lookup: failsLater,
        signal: controller.signal,
      })
      controller.abort(new Error('cancelled midway'))
      await expect(waiting).rejects.toThrow('cancelled midway')
      expect(started).toBe(1)
      await new Promise((r) => setTimeout(r, 30))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it("stops waiting for a name when the query's own timeout or cancel ends", async () => {
    const c = client({ auth: signIn, baseUrl: 'http://127.0.0.1:8080/', allowPrivateNetwork: true })
    const never = () => new Promise<{ address: string }[]>(() => {})
    const controller = new AbortController()
    const waiting = checkTokenScheme(c, new URL('http://slow-dns:8080/x'), {
      lookup: never,
      signal: controller.signal,
    })
    controller.abort(new Error('the query was cancelled'))
    await expect(waiting).rejects.toThrow('the query was cancelled')
  })

  it('may use http through an SSH tunnel (what is reached is the SSH server’s network)', async () => {
    const c = { config: { ...client({ auth: signIn }).config, ssh: { hops: [] } as never } }
    await expect(checkTokenScheme(c, new URL('http://internal-api:8080/x'))).resolves.toBe(false)
  })

  it('never over http on a resource that may not reach private networks', async () => {
    const c = client({ auth: signIn })
    const lookup = async () => [{ address: '172.18.0.5' }]
    await expect(checkTokenScheme(c, new URL('http://internal-api:8080/x'), { lookup })).rejects.toThrow(
      /only sent over https/,
    )
  })

  it('covers what a person signs in with through a custom flow with a form step, not a shared flow', async () => {
    const form = { type: 'form', name: 'signin', fields: [{ name: 'user', label: 'User' }] }
    const variable = { type: 'variable', name: 'session', value: '{{ signin.user }}' }
    const url = new URL('http://api.optiply.com/v1/webshops')
    const perPerson = client({ auth: { type: 'custom', steps: [form, variable] } })
    await expect(checkTokenScheme(perPerson, url)).rejects.toThrow(
      /What a person signs in with is only sent over https/,
    )
    await expect(checkTokenScheme(perPerson, new URL('https://api.optiply.com/v1/x'))).resolves.toBe(false)
    // A flow's own requests (auth none on its client) carry what was typed.
    const flow = { ...client({ auth: { type: 'none' } }), personalCredentials: true }
    await expect(checkTokenScheme(flow, url)).rejects.toThrow(/only sent over https/)
    // A shared flow (the resource's own secrets, no form): the admin's choice, as before.
    const shared = client({ auth: { type: 'custom', steps: [variable] } })
    await expect(checkTokenScheme(shared, url)).resolves.toBe(false)
  })

  it("leaves other sign-ins' http as it was", async () => {
    const c = client({ auth: { type: 'none' } })
    await expect(checkTokenScheme(c, new URL('http://api.optiply.com/v1/webshops'))).resolves.toBe(false)
  })
})

describe('the order of the checks on a request', () => {
  it('refuses a host the resource may not reach before looking its name up for the https rule', async () => {
    const client = createHttpClient(
      restConfigSchema.parse({
        baseUrl: 'https://api.optiply.com/v1/',
        auth: signIn,
        allowPrivateNetwork: true,
      }),
      { headers: {}, values: {} },
    )
    try {
      // `.invalid` never resolves: had the https rule looked it up first, it would say "only sent over https".
      await expect(
        httpRequest(
          client,
          { method: 'GET', url: new URL('http://elsewhere.invalid/x') },
          { signal: AbortSignal.timeout(5_000), credentials: { accessToken: async () => 'token' } as never },
        ),
      ).rejects.toThrow(/elsewhere\.invalid isn't allowed for this resource/)
    } finally {
      await destroyHttpClient(client)
    }
  })
})

describe("a connected account's grant (code exchange, refresh, revocation)", () => {
  const auth = {
    ...signIn,
    provider: 'custom' as const,
    scope: 'openid',
    authorizeParams: [],
    clientAuth: 'none' as const,
    pkce: true,
  }
  const opts = (allowPrivateNetwork: boolean) => ({
    signal: AbortSignal.timeout(5_000),
    allowPrivateNetwork,
    lookup: async () => [{ address: '8.8.8.8' }],
  })

  it('is only exchanged over https', async () => {
    const http = { ...auth, tokenUrl: 'http://login.example.com/oauth/token' }
    await expect(
      exchangeCode(
        http,
        undefined,
        { code: 'c', redirectUri: 'https://x/cb', codeVerifier: 'v' },
        opts(false),
      ),
    ).rejects.toThrow(/only exchanged over https/)
    await expect(refreshAccessToken(http, undefined, 'refresh', opts(false))).rejects.toThrow(
      /only exchanged over https/,
    )
    // A public host stays refused even on a private-network resource.
    await expect(refreshAccessToken(http, undefined, 'refresh', opts(true))).rejects.toThrow(
      /only exchanged over https/,
    )
    const revoke = { ...http, revokeUrl: 'http://login.example.com/oauth/revoke' }
    await expect(
      revokeToken(revoke, undefined, { value: 'refresh', type: 'refresh_token' }, opts(false)),
    ).rejects.toThrow(/only exchanged over https/)
  })
})
