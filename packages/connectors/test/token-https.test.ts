import { describe, expect, it } from 'vitest'
import { checkHost } from '../src/http-core'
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
    expect(() => checkHost(c, new URL('https://api.optiply.com/v1/webshops'))).not.toThrow()
    expect(() => checkHost(c, new URL('http://api.optiply.com/v1/webshops'))).toThrow(/only sent over https/)
  })

  it('may use http on a private-network resource (an admin’s local stand-in)', () => {
    const c = client({ auth: signIn, baseUrl: 'http://127.0.0.1:8080/', allowPrivateNetwork: true })
    expect(() => checkHost(c, new URL('http://127.0.0.1:8080/x'))).not.toThrow()
  })

  it("leaves other sign-ins' http as it was", () => {
    const c = client({ auth: { type: 'none' } })
    expect(() => checkHost(c, new URL('http://api.optiply.com/v1/webshops'))).not.toThrow()
  })
})
