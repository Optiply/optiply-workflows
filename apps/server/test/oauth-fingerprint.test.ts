import { describe, expect, it } from 'vitest'
import { authFingerprint } from '../src/services/oauth-tokens'

// Connected accounts go with the settings they were granted under (the consent fingerprint): the sign-in and where
// the token may go. An SDK's allowed hosts are where its runner lets the token go (security review, 2026-12-02).

const auth = {
  type: 'oauth2AuthorizationCode',
  authorizeUrl: 'https://login.optiply.com/authorize',
  tokenUrl: 'https://login.optiply.com/oauth/token',
  clientId: 'c',
  clientAuth: 'none',
  tokens: 'perUser',
}
const sdk = (config: Record<string, unknown>) =>
  authFingerprint('sdk', { auth, setup: '', baseUrl: 'https://api.optiply.com', ...config })

describe("an SDK's consent fingerprint", () => {
  it('changes when its allowed hosts change, so everyone connects again', () => {
    const before = sdk({ allowedHosts: ['api.optiply.com'] })
    expect(before).not.toBeNull()
    expect(sdk({ allowedHosts: ['api.optiply.com', 'attacker.example'] })).not.toBe(before)
    expect(sdk({ allowedHosts: [] })).not.toBe(before)
    // The order doesn't matter.
    expect(sdk({ allowedHosts: ['b.optiply.com', 'a.optiply.com'] })).toBe(
      sdk({ allowedHosts: ['a.optiply.com', 'b.optiply.com'] }),
    )
  })

  it('changes with the base URL, and stays the same for the same settings', () => {
    expect(sdk({})).toBe(sdk({}))
    expect(sdk({ baseUrl: 'https://elsewhere.example' })).not.toBe(sdk({}))
  })
})
