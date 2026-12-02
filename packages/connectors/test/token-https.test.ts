import { describe, expect, it } from 'vitest'
import { checkTokenScheme } from '../src/http-core'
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
  it('only goes over https', () => {
    const c = client({ auth: signIn })
    expect(() => checkTokenScheme(c, new URL('https://api.optiply.com/v1/webshops'))).not.toThrow()
    expect(() => checkTokenScheme(c, new URL('http://api.optiply.com/v1/webshops'))).toThrow(
      /only sent over https/,
    )
  })

  it('may use http to a private address on a private-network resource, never to a public host', () => {
    const c = client({ auth: signIn, baseUrl: 'http://127.0.0.1:8080/', allowPrivateNetwork: true })
    expect(() => checkTokenScheme(c, new URL('http://127.0.0.1:8080/x'))).not.toThrow()
    expect(() => checkTokenScheme(c, new URL('http://localhost:8080/x'))).not.toThrow()
    expect(() => checkTokenScheme(c, new URL('http://10.1.2.3/x'))).not.toThrow()
    expect(() => checkTokenScheme(c, new URL('http://api.optiply.com/x'))).toThrow(/only sent over https/)
    expect(() => checkTokenScheme(c, new URL('http://8.8.8.8/x'))).toThrow(/only sent over https/)
  })

  it('may use http through an SSH tunnel (what is reached is the SSH server’s network)', () => {
    const c = { config: { ...client({ auth: signIn }).config, ssh: { hops: [] } as never } }
    expect(() => checkTokenScheme(c, new URL('http://internal-api:8080/x'))).not.toThrow()
  })

  it("leaves other sign-ins' http as it was", () => {
    const c = client({ auth: { type: 'none' } })
    expect(() => checkTokenScheme(c, new URL('http://api.optiply.com/v1/webshops'))).not.toThrow()
  })
})
