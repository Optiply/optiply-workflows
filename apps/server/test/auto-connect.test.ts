import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  auditEvents,
  groups,
  oauthAutoConnectOptouts,
  oauthTokens,
  permissions,
  resourceConfigs,
} from '@ow/db'
import { and, eq, isNotNull } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  approvalFingerprint,
  onlyOptiply,
  quietConnectProblem,
  quietConnectSummary,
} from '../src/services/auto-connect'
import { authFingerprint, saveTokens } from '../src/services/oauth-tokens'
import { effectiveConfig } from '../src/services/resources'
import { createLocalUser, login, startTestApp, type TestEnv, trpc } from './helpers'

// Connecting people's own accounts when they sign in (session 67): after a sign-in through Auth0, the browser goes
// through a quiet connect (`prompt=none`) for each per-person resource signing in at the same provider whose tokens
// only reach Optiply, then on to the page asked for. Against a fake Auth0 (discovery, token endpoint, JWKS); its
// /authorize answers are played by the test.

const CLIENT_ID = 'test-auth0-spa-client'

interface Fake {
  base: string
  /** The next sign-in ID token's claims (the test reads the nonce from /authorize). */
  claims: Record<string, unknown>
  /** The codes exchanged for a resource (not the sign-in's). */
  resourceCodes: string[]
  /** Whose account a resource's code connects (its ID token's email). */
  resourceEmail: string
  /** The ID token's claims for a resource's code instead (an unverified email, a name only). */
  resourceClaims?: Record<string, unknown>
  stop(): Promise<void>
}

async function startFakeAuth0(): Promise<Fake> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const fake = { claims: {}, resourceCodes: [], resourceEmail: 'member@optiply.nl' } as unknown as Fake
  const server: Server = createServer(async (req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const path = new URL(req.url ?? '/', fake.base).pathname
    if (path === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: `${fake.base}/`,
        authorization_endpoint: `${fake.base}/authorize`,
        token_endpoint: `${fake.base}/oauth/token`,
        jwks_uri: `${fake.base}/.well-known/jwks.json`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
      })
    }
    if (path === '/.well-known/jwks.json') return json(200, { keys: [jwk] })
    if (path === '/oauth/token' && req.method === 'POST') {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const form = new URLSearchParams(Buffer.concat(chunks).toString())
      const code = form.get('code') ?? ''
      const now = Math.floor(Date.now() / 1000)
      if (code !== 'sign-in-code') {
        fake.resourceCodes.push(code)
        return json(200, {
          access_token: `Access-${code}`,
          refresh_token: `Refresh-${code}`,
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: `${b64({ alg: 'none' })}.${b64(fake.resourceClaims ?? { email: fake.resourceEmail, email_verified: true })}.x`,
        })
      }
      const header = b64({ alg: 'RS256', typ: 'JWT', kid: 'k1' })
      const payload = b64({ iss: `${fake.base}/`, aud: CLIENT_ID, iat: now, exp: now + 600, ...fake.claims })
      const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString(
        'base64url',
      )
      return json(200, {
        access_token: 'opaque-access',
        token_type: 'Bearer',
        expires_in: 3600,
        id_token: `${header}.${payload}.${signature}`,
      })
    }
    json(404, { error: 'not_found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  fake.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  fake.stop = () => new Promise((resolve) => server.close(() => resolve()))
  return fake
}

let fake: Fake
let env: TestEnv
let admin: ReturnType<typeof trpc>
let memberId: string
let prodId: string
let allUsersId: string

beforeAll(async () => {
  fake = await startFakeAuth0()
  env = await startTestApp({
    OIDC_ISSUER: `${fake.base}/`,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_PROVIDER_NAME: 'Optiply',
    OIDC_ALLOW_HTTP: 'true',
  })
  await createLocalUser(env.db, 'admin@optiply.nl', { admin: true })
  memberId = (await createLocalUser(env.db, 'member@optiply.nl')).id
  admin = trpc(env.app, await login(env.app, 'admin@optiply.nl'))
  const envs = (await admin.query('environments.list')).body.result!.data as { id: string; slug: string }[]
  prodId = envs.find((e) => e.slug === 'production')!.id
  allUsersId = (await env.db.select().from(groups).where(eq(groups.systemKind, 'all_users')))[0]!.id
})
afterAll(async () => {
  await env?.stop()
  await fake?.stop()
})

// biome-ignore lint/suspicious/noExplicitAny: test JSON
const data = (res: { body: { result?: { data: unknown } } }) => res.body.result?.data as any

/** Per-person sign-in at the fake Auth0, as the prod Optiply SDK resource has it. */
const optiplyAuth = (overrides: Record<string, unknown> = {}) => ({
  type: 'oauth2AuthorizationCode',
  authorizeUrl: `${fake.base}/authorize`,
  tokenUrl: `${fake.base}/oauth/token`,
  clientId: CLIENT_ID,
  clientAuth: 'none',
  scope: 'openid profile email offline_access',
  authorizeParams: [
    { key: 'audience', value: 'https://api.optiply.com/internal' },
    { key: 'prompt', value: 'consent' },
  ],
  tokens: 'perUser',
  ...overrides,
})

/** A REST resource in production; members may use it unless `grant` is false. */
async function restResource(
  slug: string,
  config: { baseUrl?: string; allowedHosts?: string[]; auth?: Record<string, unknown> } = {},
  grant = true,
  /** An admin approves quiet connects (refused, and left so, for a resource that can't have them). */
  approve = true,
) {
  const created = await admin.mutate('resources.create', { type: 'rest', name: slug, slug })
  expect(created.status, JSON.stringify(created.body)).toBe(200)
  const id = data(created).id as string
  const saved = await admin.mutate('resources.saveConfig', {
    resourceId: id,
    environmentId: prodId,
    config: {
      baseUrl: config.baseUrl ?? 'https://api.optiply.com/v1/',
      allowedHosts: config.allowedHosts ?? [],
      auth: config.auth ?? optiplyAuth(),
      // The fake Auth0 is on 127.0.0.1.
      allowPrivateNetwork: true,
    },
    secrets: {},
  })
  expect(saved.status, JSON.stringify(saved.body)).toBe(200)
  if (grant) {
    await env.db.insert(permissions).values({
      groupId: allUsersId,
      objectType: 'resource',
      objectId: id,
      environmentId: prodId,
      level: 'use',
    })
  }
  if (approve) await approval(id, true)
  return id
}

/**
 * An admin approves (or withdraws) quiet connects on a resource in production, sending back the settings'
 * fingerprint the panel showed (or `fingerprint`).
 */
async function approval(resourceId: string, approved: boolean, as = admin, fingerprint?: string) {
  const shown =
    approved && fingerprint === undefined
      ? (await autoConnectOf(resourceId))?.review?.fingerprint
      : fingerprint
  return as.mutate('resources.autoConnectApproval', {
    resourceId,
    environmentId: prodId,
    approved,
    ...(shown && { fingerprint: shown }),
  })
}

/** The resource's OAuth state in production, as the panel reads it (as the admin). */
async function autoConnectOf(resourceId: string) {
  const res = await admin.query('resources.oauthConnections', { resourceId })
  // biome-ignore lint/suspicious/noExplicitAny: test JSON
  return (data(res).environments as any[]).find((e) => e.environmentId === prodId)?.autoConnect
}

/** The member's held-back (failed) quiet connects. */
const holdBacks = () =>
  env.db
    .select()
    .from(oauthAutoConnectOptouts)
    .where(and(eq(oauthAutoConnectOptouts.userId, memberId), isNotNull(oauthAutoConnectOptouts.retryAfter)))

/** As if the day were over: failed quiet connects are tried again. */
const clearHoldBacks = () =>
  env.db
    .delete(oauthAutoConnectOptouts)
    .where(and(eq(oauthAutoConnectOptouts.userId, memberId), isNotNull(oauthAutoConnectOptouts.retryAfter)))

const configOf = async (resourceId: string) =>
  (await env.db.select().from(resourceConfigs).where(eq(resourceConfigs.resourceId, resourceId)))[0]!

const memberTokens = async (resourceId: string) =>
  env.db
    .select()
    .from(oauthTokens)
    .where(
      and(
        eq(oauthTokens.resourceConfigId, (await configOf(resourceId)).id),
        eq(oauthTokens.userId, memberId),
      ),
    )

/** A browser's cookies: what responses set, without what they clear. */
class Jar {
  private readonly cookies = new Map<string, string>()
  take(res: { cookies: { name: string; value: string; maxAge?: number; expires?: Date }[] }) {
    for (const c of res.cookies) {
      const cleared = c.value === '' || c.maxAge === 0 || (c.expires && c.expires.getTime() <= Date.now())
      if (cleared) this.cookies.delete(c.name)
      else this.cookies.set(c.name, c.value)
    }
  }
  /** Forgets the cookies whose name starts so (a cookie the browser lost). */
  drop(prefix: string) {
    for (const name of [...this.cookies.keys()]) if (name.startsWith(prefix)) this.cookies.delete(name)
  }
  get(name: string) {
    return this.cookies.get(name)
  }
  has(name: string) {
    return this.cookies.has(name)
  }
  get header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ')
  }
}

/** How the provider answers a quiet /authorize: a code, or an error. */
/** A code, an error, or `stranded`: the provider shows a page of its own and never sends the browser back. */
type Answered = { code: string } | { error: string; error_description?: string } | { stranded: true }
type Answer = (authorize: URL, jar: Jar) => Answered | Promise<Answered>
const grantAll = (authorize: URL): Answered => ({
  code: `code-${authorize.searchParams.get('state')!.slice(0, 8)}`,
})

/**
 * Signs in as the member through the fake Auth0 and follows the browser's redirects: our routes are injected, the
 * provider's /authorize answers by `answer`. Returns where it ended and the /authorize requests it made.
 */
async function signInAndFollow(next?: string, answer: Answer = grantAll) {
  const { jar, res } = await signIn(next)
  const afterSignIn = String(res.headers.location)
  const chainStarted = jar.has('ow_autoconnect')
  const followed = await follow(jar, res, answer)
  // Before the callback: the sign-in's start to the provider, and the provider's answer.
  return {
    afterSignIn,
    chainStarted,
    ...followed,
    redirects: 2 + followed.redirects,
  }
}

/** Signs in as the member through the fake Auth0: the callback's response, and the browser's cookies after it. */
async function signIn(next?: string) {
  const jar = new Jar()
  const start = await env.app.inject({
    method: 'GET',
    url: `/api/auth/oidc/start${next === undefined ? '' : `?next=${encodeURIComponent(next)}`}`,
  })
  jar.take(start)
  const signInAuthorize = new URL(start.headers.location as string)
  fake.claims = {
    sub: 'auth0|member',
    email: 'member@optiply.nl',
    email_verified: true,
    nonce: signInAuthorize.searchParams.get('nonce'),
  }
  const res = await env.app.inject({
    method: 'GET',
    url: `/api/auth/oidc/callback?code=sign-in-code&state=${signInAuthorize.searchParams.get('state')}`,
    headers: { cookie: jar.header },
  })
  jar.take(res)
  return { jar, res }
}

/** Follows the browser's redirects from `res`: our routes injected, the provider's /authorize answered by `answer`. */
async function follow(
  jar: Jar,
  first: Awaited<ReturnType<TestEnv['app']['inject']>>,
  answer: Answer = grantAll,
) {
  let res = first
  const authorizes: URL[] = []
  /** Redirects the browser followed in a row: ours (3xx) and the provider's answers (back to our callback). */
  let redirects = 0
  for (let hops = 0; hops < 50; hops++) {
    const location = String(res.headers.location ?? '')
    if (res.statusCode < 300 || res.statusCode > 399 || !location) break
    redirects++
    let url: string
    if (location.startsWith(`${fake.base}/authorize`)) {
      const authorize = new URL(location)
      authorizes.push(authorize)
      const answered = await answer(authorize, jar)
      if ('stranded' in answered) return { end: location, status: res.statusCode, authorizes, jar, redirects }
      redirects++
      const query = new URLSearchParams({ ...answered, state: authorize.searchParams.get('state')! })
      url = `/api/oauth/callback?${query}`
    } else if (location.startsWith('/api/')) {
      url = location
    } else {
      break
    }
    res = await env.app.inject({ method: 'GET', url, headers: { cookie: jar.header } })
    jar.take(res)
  }
  return { end: String(res.headers.location), status: res.statusCode, authorizes, jar, redirects }
}

/**
 * Connects whatever is left from earlier tests (held-back ones too), so each test starts from nothing to connect and
 * runs the same alone (`-t`) as in the file.
 */
async function settle() {
  await clearHoldBacks()
  for (let i = 0; i < 6; i++) {
    if ((await signInAndFollow('/settled')).afterSignIn === '/settled') return
  }
  throw new Error('Accounts were still left to connect after 6 sign-ins')
}

beforeEach(async () => {
  if (env) await settle()
})

describe('connecting own accounts after signing in', () => {
  it('connects each Optiply resource quietly, then opens the page asked for', async () => {
    const sdkApi = await restResource('optiply_api')
    // Not connected on their own: tokens that could go elsewhere, a shared account, another provider, a token URL
    // elsewhere, and a resource the member may not use.
    await restResource('elsewhere', { baseUrl: 'https://api.example.com/' })
    await restResource('allowed_elsewhere', { allowedHosts: ['api.optiply.com', 'hooks.example.com'] })
    await restResource('shared_account', { auth: optiplyAuth({ tokens: 'shared' }) })
    await restResource('other_provider', {
      auth: optiplyAuth({
        authorizeUrl: 'https://login.example.com/authorize',
        tokenUrl: 'https://login.example.com/oauth/token',
      }),
    })
    await restResource('token_elsewhere', {
      auth: optiplyAuth({ tokenUrl: 'https://tokens.example.com/oauth/token' }),
    })
    await restResource('not_shared', {}, false)

    const run = await signInAndFollow('/apps/abc?page=1')
    expect(run.afterSignIn).toBe('/api/oauth/auto')
    expect(run.chainStarted).toBe(true)
    expect(run.end).toBe('/apps/abc?page=1')
    // One quiet request, for the one resource: no screen, the resource's own settings otherwise.
    expect(run.authorizes).toHaveLength(1)
    expect(Object.fromEntries(run.authorizes[0]!.searchParams)).toMatchObject({
      prompt: 'none',
      client_id: CLIENT_ID,
      audience: 'https://api.optiply.com/internal',
      scope: 'openid profile email offline_access',
      code_challenge_method: 'S256',
      redirect_uri: 'http://localhost:5173/api/oauth/callback',
      response_mode: 'query',
    })
    expect(run.jar.has('ow_autoconnect')).toBe(false)

    const [row] = await memberTokens(sdkApi)
    expect(row).toMatchObject({ status: 'active', userId: memberId })
    const audits = await env.db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, 'resource.oauth_connected'), eq(auditEvents.objectId, sdkApi)))
    expect(audits).toHaveLength(1)
    expect(audits[0]!.metadata).toMatchObject({ account: 'user', automatic: true })
  })

  it('goes straight to the page when everything is connected', async () => {
    await restResource('optiply_connected_first')
    await signInAndFollow()
    const run = await signInAndFollow('/apps/abc')
    expect(run.afterSignIn).toBe('/apps/abc')
    expect(run.chainStarted).toBe(false)
    expect(run.authorizes).toHaveLength(0)
  })

  it('connects again when the account needs a reconnect', async () => {
    const sdkApi = await restResource('optiply_reconnect')
    await signInAndFollow()
    expect(await memberTokens(sdkApi)).toHaveLength(1)
    await env.db
      .update(oauthTokens)
      .set({ status: 'reconnect' })
      .where(eq(oauthTokens.resourceConfigId, (await configOf(sdkApi)).id))
    const run = await signInAndFollow()
    expect(run.afterSignIn).toBe('/api/oauth/auto')
    expect(run.authorizes).toHaveLength(1)
    expect(run.end).toBe('/')
    expect((await memberTokens(sdkApi))[0]!.status).toBe('active')
  })

  it("skips what the provider can't answer without a screen, and holds it back a day", async () => {
    const second = await restResource('optiply_api_2')
    const before = fake.resourceCodes.length
    const run = await signInAndFollow('/workflows', () => ({ error: 'login_required' }))
    expect(run.end).toBe('/workflows')
    expect(run.authorizes).toHaveLength(1)
    expect(new URL(run.authorizes[0]!.href).searchParams.get('prompt')).toBe('none')
    expect(fake.resourceCodes.length).toBe(before)
    expect(await memberTokens(second)).toHaveLength(0)
    const [held] = await holdBacks()
    expect(held!.retryAfter!.getTime() - Date.now()).toBeGreaterThan(23 * 3600_000)
    // The next sign-in doesn't try it again (straight to the page)...
    const soon = await signInAndFollow('/apps')
    expect(soon.afterSignIn).toBe('/apps')
    // ...until the day is over.
    await clearHoldBacks()
    const later = await signInAndFollow()
    expect(later.authorizes).toHaveLength(1)
    expect(await memberTokens(second)).toHaveLength(1)
  })

  it('goes on with the chain when a quiet callback lost its pending cookie', async () => {
    const third = await restResource('optiply_api_3')
    let lost = true
    const run = await signInAndFollow('/apps', (authorize, jar) => {
      // The first answer comes back after the browser lost its pending cookie.
      if (lost) {
        lost = false
        jar.drop('ow_oauth_')
      }
      return grantAll(authorize)
    })
    expect(run.end).toBe('/apps')
    expect(run.status).toBe(302)
    expect(await memberTokens(third)).toHaveLength(0)
  })
})

describe('the account a quiet connect brings', () => {
  it("is kept only when it's the person signed in", async () => {
    const other = await restResource('optiply_api_5')
    fake.resourceEmail = 'support-login@optiply.nl'
    try {
      const run = await signInAndFollow('/apps')
      expect(run.end).toBe('/apps')
      expect(await memberTokens(other)).toHaveLength(0)
    } finally {
      fake.resourceEmail = 'member@optiply.nl'
    }
    // Not an unverified email, nor a name that looks like their email.
    for (const claims of [
      { email: 'member@optiply.nl', email_verified: false },
      { email: 'member@optiply.nl' },
      { name: 'member@optiply.nl' },
    ]) {
      await clearHoldBacks()
      fake.resourceClaims = claims
      try {
        await signInAndFollow()
        expect(await memberTokens(other), JSON.stringify(claims)).toHaveLength(0)
      } finally {
        fake.resourceClaims = undefined
      }
    }
    // Their own account (any case) is kept.
    await clearHoldBacks()
    fake.resourceEmail = 'Member@Optiply.nl'
    try {
      await signInAndFollow()
      expect(await memberTokens(other)).toHaveLength(1)
    } finally {
      fake.resourceEmail = 'member@optiply.nl'
    }
  })
})

describe('a chain that runs into trouble', () => {
  const breakSecrets = async (resourceId: string) =>
    env.db
      .update(resourceConfigs)
      .set({ secrets: 'not-a-sealed-value' })
      .where(eq(resourceConfigs.resourceId, resourceId))

  it('never connects quietly a resource asking for another answer mode (it would strand the browser)', async () => {
    const id = await restResource('optiply_web_message', {
      auth: optiplyAuth({
        authorizeParams: [
          { key: 'audience', value: 'https://api.optiply.com/internal' },
          { key: 'response_mode', value: 'web_message' },
        ],
      }),
    })
    // Only `audience` and `prompt` may be set: it isn't eligible (every quiet request also sets response_mode=query).
    expect(await autoConnectOf(id)).toMatchObject({ eligible: false })
    const run = await signInAndFollow('/apps')
    expect(run.afterSignIn).toBe('/apps')
    expect(await memberTokens(id)).toHaveLength(0)
  })

  it('goes on to the page when a resource fails before the provider', async () => {
    const id = await restResource('optiply_broken_start')
    await breakSecrets(id)
    const run = await signInAndFollow('/apps')
    expect(run.end).toBe('/apps')
    expect(run.authorizes).toHaveLength(0)
    await env.db.delete(resourceConfigs).where(eq(resourceConfigs.resourceId, id))
  })

  it('goes on to the page when a resource fails on the way back', async () => {
    const id = await restResource('optiply_broken_back')
    const run = await signInAndFollow('/apps', async (authorize) => {
      await breakSecrets(id)
      return grantAll(authorize)
    })
    expect(run.status).toBe(302)
    expect(run.end).toBe('/apps')
    expect(await memberTokens(id)).toHaveLength(0)
    await env.db.delete(resourceConfigs).where(eq(resourceConfigs.resourceId, id))
  })
})

describe('an account the person disconnected', () => {
  it("isn't connected again by signing in, until they connect it by hand", async () => {
    const api = await restResource('optiply_disconnect_me')
    await signInAndFollow()
    expect(await memberTokens(api)).toHaveLength(1)
    const { jar } = await signIn()
    const member = trpc(env.app, jar.header)
    const res = await member.mutate('resources.oauthDisconnect', {
      resourceId: api,
      environmentId: prodId,
      account: 'mine',
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(await memberTokens(api)).toHaveLength(0)
    const config = await configOf(api)
    const optedOut = () =>
      env.db
        .select()
        .from(oauthAutoConnectOptouts)
        .where(
          and(
            eq(oauthAutoConnectOptouts.userId, memberId),
            eq(oauthAutoConnectOptouts.resourceConfigId, config.id),
          ),
        )
    expect(await optedOut()).toHaveLength(1)

    await signInAndFollow()
    expect(await memberTokens(api)).toHaveLength(0)

    // Connect by hand: the opt-out goes, the account is there.
    const start = await env.app.inject({
      method: 'GET',
      url: `/api/oauth/start?resourceId=${api}&environmentId=${prodId}&account=mine`,
      headers: { cookie: jar.header },
    })
    jar.take(start)
    const manual = await follow(jar, start)
    expect(manual.status).toBe(200)
    expect(await memberTokens(api)).toHaveLength(1)
    expect(await optedOut()).toHaveLength(0)
  })
})

describe('the chain route', () => {
  it('sends a signed-out browser to sign in, and a browser with no chain home', async () => {
    const signedOut = await env.app.inject({ method: 'GET', url: '/api/oauth/auto' })
    expect(signedOut.headers.location).toBe('/login')
    const cookie = await login(env.app, 'member@optiply.nl')
    const noChain = await env.app.inject({ method: 'GET', url: '/api/oauth/auto', headers: { cookie } })
    expect(noChain.headers.location).toBe('/')
  })

  it("can't be started by a link from elsewhere", async () => {
    await restResource('optiply_link_target')
    const cookie = await login(env.app, 'member@optiply.nl')
    const res = await env.app.inject({
      method: 'GET',
      url: '/api/oauth/auto?start=1&next=/apps',
      headers: { cookie },
    })
    expect(res.headers.location).toBe('/')
    expect(res.cookies.find((c) => c.name === 'ow_autoconnect')?.value ?? '').toBe('')
  })

  it('only ends on a page of this site', async () => {
    await restResource('optiply_next_target')
    for (const next of ['https://evil.example/', '//evil.example/x', '/\\evil.example', '/apps/ok']) {
      await clearHoldBacks()
      const run = await signInAndFollow(next, () => ({ error: 'login_required' }))
      expect(run.authorizes.length, next).toBeGreaterThan(0)
      expect(run.end, next).toBe(next === '/apps/ok' ? '/apps/ok' : '/')
    }
  })

  it("doesn't go on with another person's chain", async () => {
    await restResource('optiply_chain_target')
    const { res: signedIn } = await signIn('/apps')
    const chain = signedIn.cookies.find((c) => c.name === 'ow_autoconnect')
    expect(chain, 'the sign-in started a chain').toBeDefined()
    expect(chain).toMatchObject({ path: '/api/oauth', httpOnly: true, sameSite: 'Lax' })
    const adminCookie = await login(env.app, 'admin@optiply.nl')
    const res = await env.app.inject({
      method: 'GET',
      url: '/api/oauth/auto',
      headers: { cookie: `${adminCookie}; ow_autoconnect=${chain!.value}` },
    })
    expect(res.headers.location).toBe('/')
    expect(res.cookies.find((c) => c.name === 'ow_autoconnect')?.value).toBe('')
  })
})

describe('the browser’s redirect budget and stray answers', () => {
  it('connects at most 3 accounts per sign-in (browsers stop after 16-20 redirects), the rest at the next', async () => {
    await settle()
    const ids: string[] = []
    for (let i = 1; i <= 5; i++) ids.push(await restResource(`optiply_many_${i}`))
    const first = await signInAndFollow('/apps')
    expect(first.authorizes).toHaveLength(3)
    expect(first.end).toBe('/apps')
    // Redirects the browser followed in a row, counted: start → provider → callback → chain (3), 3 per account (9),
    // then the page (1). Chrome and Firefox stop at 20, Safari possibly at 16.
    expect(first.redirects).toBe(13)
    expect(first.redirects).toBeLessThanOrEqual(16)
    const second = await signInAndFollow()
    expect(second.authorizes).toHaveLength(2)
    for (const id of ids) expect(await memberTokens(id)).toHaveLength(1)
  })

  it('holds back an account whose provider never sends the browser back, so only one sign-in is caught', async () => {
    await settle()
    const id = await restResource('optiply_stranded')
    const run = await signInAndFollow('/apps', () => ({ stranded: true }))
    expect(run.end).toMatch(/\/authorize\?/)
    // The next sign-in doesn't go there again: straight to the page.
    const next = await signInAndFollow('/apps')
    expect(next.afterSignIn).toBe('/apps')
    expect(await memberTokens(id)).toHaveLength(0)
    // Once the day is over it's tried again, and a quiet connect that works leaves no hold-back.
    await clearHoldBacks()
    await signInAndFollow()
    expect(await memberTokens(id)).toHaveLength(1)
    expect(await holdBacks()).toHaveLength(0)
  })

  it('counts only the accounts that went to the provider towards the limit', async () => {
    await settle()
    const broken: string[] = []
    for (let i = 1; i <= 3; i++) {
      const id = await restResource(`optiply_aa_broken_${i}`)
      await env.db
        .update(resourceConfigs)
        .set({ secrets: 'not-a-sealed-value' })
        .where(eq(resourceConfigs.resourceId, id))
      broken.push(id)
    }
    const fine = [await restResource('optiply_zz_fine_1'), await restResource('optiply_zz_fine_2')]
    const run = await signInAndFollow('/apps')
    expect(run.end).toBe('/apps')
    expect(run.authorizes).toHaveLength(2)
    for (const id of fine) expect(await memberTokens(id)).toHaveLength(1)
    for (const id of broken) await env.db.delete(resourceConfigs).where(eq(resourceConfigs.resourceId, id))
  })

  it("leaves a manual Connect's answer alone, even with a chain cookie left over", async () => {
    await settle()
    const manualOnly = await restResource('optiply_manual')
    const leftover = await restResource('optiply_leftover')
    // A sign-in whose chain stopped at its first quiet connect: its cookie stays.
    const { jar, res } = await signIn()
    jar.take(res)
    const hop = await env.app.inject({
      method: 'GET',
      url: '/api/oauth/auto',
      headers: { cookie: jar.header },
    })
    jar.take(hop)
    expect(jar.has('ow_autoconnect')).toBe(true)
    // A manual Connect whose pending cookie got lost comes back.
    const start = await env.app.inject({
      method: 'GET',
      url: `/api/oauth/start?resourceId=${manualOnly}&environmentId=${prodId}&account=mine`,
      headers: { cookie: jar.header },
    })
    const state = new URL(String(start.headers.location)).searchParams.get('state')!
    const back = await env.app.inject({
      method: 'GET',
      url: `/api/oauth/callback?code=manual-code&state=${state}`,
      headers: { cookie: jar.header },
    })
    expect(back.statusCode).toBe(400)
    expect(back.body).toContain('This sign-in expired or was started elsewhere')
    expect(await memberTokens(leftover)).toHaveLength(0)
  })

  it('goes on to the page when a quiet answer is unreadable, and holds that account back', async () => {
    await settle()
    const id = await restResource('optiply_unreadable')
    const run = await signInAndFollow('/apps', () => ({
      error: 'login_required',
      error_description: 'x'.repeat(1500),
    }))
    expect(run.status).toBe(302)
    expect(run.end).toBe('/apps')
    const config = await configOf(id)
    expect((await holdBacks()).map((h) => h.resourceConfigId)).toContain(config.id)
  })
})

describe('admin approval', () => {
  it('connects nothing until an admin approves the settings, and only admins approve', async () => {
    await clearHoldBacks()
    await signInAndFollow()
    const id = await restResource('optiply_unapproved', {}, true, false)
    expect(await autoConnectOf(id)).toMatchObject({ eligible: true, approved: false, changed: false })
    expect((await signInAndFollow('/apps')).afterSignIn).toBe('/apps')
    expect(await memberTokens(id)).toHaveLength(0)

    const member = trpc(env.app, await login(env.app, 'member@optiply.nl'))
    expect((await approval(id, true, member)).status).toBe(403)

    // The admin is shown what they approve: the provider, client, scope, audience and where tokens go.
    expect((await autoConnectOf(id)).review).toMatchObject({
      provider: fake.base,
      authorizeUrl: `${fake.base}/authorize`,
      authorizeParams: ['audience=https://api.optiply.com/internal', 'prompt=consent'],
      clientId: CLIENT_ID,
      scope: 'openid profile email offline_access',
      audience: 'https://api.optiply.com/internal',
      sendsTo: ['api.optiply.com'],
      fingerprint: expect.any(String),
    })
    expect((await approval(id, true)).status).toBe(200)
    expect(await autoConnectOf(id)).toMatchObject({
      eligible: true,
      approved: true,
      active: true,
      changed: false,
    })
    await signInAndFollow()
    expect(await memberTokens(id)).toHaveLength(1)
    const audits = await env.db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, 'resource.auto_connect_approved'), eq(auditEvents.objectId, id)))
    expect(audits).toHaveLength(1)
    expect(audits[0]!.metadata).toMatchObject({ fingerprint: expect.any(String) })
  })

  it('approves only the settings the admin was shown', async () => {
    const id = await restResource('optiply_shown', {}, true, false)
    const shown = (await autoConnectOf(id)).review.fingerprint
    // An editor saves other settings before the admin clicks.
    await admin.mutate('resources.saveConfig', {
      resourceId: id,
      environmentId: prodId,
      config: {
        baseUrl: 'https://api.optiply.com/v1/',
        allowedHosts: [],
        auth: optiplyAuth({ scope: 'openid email offline_access write:everything' }),
        allowPrivateNetwork: true,
      },
      secrets: {},
    })
    const res = await approval(id, true, admin, shown)
    expect(res.status).toBe(409)
    expect(JSON.stringify(res.body)).toContain('The settings changed since you opened this page')
    expect((await approval(id, true, admin, 'x'.repeat(10))).status).toBe(409)
    expect(await autoConnectOf(id)).toMatchObject({ approved: false })
  })

  it('needs PKCE on, and tells admins so', async () => {
    const id = await restResource('optiply_no_pkce', { auth: optiplyAuth({ pkce: false }) }, true, false)
    expect(await autoConnectOf(id)).toMatchObject({ eligible: false, problem: 'PKCE must be on.' })
  })

  it("shows non-admins whether it's on, not the settings", async () => {
    const id = await restResource('optiply_shown_member', {}, true, false)
    const member = trpc(env.app, await login(env.app, 'member@optiply.nl'))
    const res = await member.query('resources.oauthConnections', { resourceId: id })
    // biome-ignore lint/suspicious/noExplicitAny: test JSON
    const state = (data(res).environments as any[]).find((e) => e.environmentId === prodId).autoConnect
    expect(state).toMatchObject({ eligible: true, approved: false, review: null })
  })

  it("can't be approved for a resource whose tokens could go elsewhere", async () => {
    const id = await restResource(
      'optiply_unapprovable',
      { baseUrl: 'https://api.example.com/' },
      true,
      false,
    )
    expect(await autoConnectOf(id)).toMatchObject({ eligible: false, approved: false, changed: false })
    const res = await approval(id, true)
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain("can't connect accounts on its own")
  })

  it('pauses when the settings change, until an admin approves them again; withdrawing stops it', async () => {
    const id = await restResource('optiply_changing')
    const save = (scope: string) =>
      admin.mutate('resources.saveConfig', {
        resourceId: id,
        environmentId: prodId,
        config: {
          baseUrl: 'https://api.optiply.com/v1/',
          allowedHosts: [],
          auth: optiplyAuth({ scope }),
          allowPrivateNetwork: true,
        },
        secrets: {},
      })
    await clearHoldBacks()
    await signInAndFollow()
    expect(await memberTokens(id)).toHaveLength(1)
    // A new scope: accounts go (as before), and nobody is connected again quietly with it.
    expect((await save('openid profile email offline_access read:everything')).status).toBe(200)
    expect(await autoConnectOf(id)).toMatchObject({ eligible: true, approved: false, changed: true })
    expect(await memberTokens(id)).toHaveLength(0)
    expect((await signInAndFollow('/apps')).afterSignIn).toBe('/apps')
    expect(await memberTokens(id)).toHaveLength(0)
    // Approved again: connects.
    await approval(id, true)
    await signInAndFollow()
    expect(await memberTokens(id)).toHaveLength(1)
    // Withdrawn, then settings change again: nothing connects.
    expect((await approval(id, false)).status).toBe(200)
    expect(await autoConnectOf(id)).toMatchObject({ eligible: true, approved: false, changed: false })
    await save('openid email offline_access')
    expect((await signInAndFollow('/apps')).afterSignIn).toBe('/apps')
    expect(await memberTokens(id)).toHaveLength(0)
  })
})

describe('an SDK resource', () => {
  it('is approved and sent to the provider quietly like the others', async () => {
    const created = await admin.mutate('resources.create', {
      type: 'sdk',
      name: 'optiply_sdk_e2e',
      slug: 'optiply_sdk_e2e',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const id = data(created).id as string
    const saved = await admin.mutate('resources.saveConfig', {
      resourceId: id,
      environmentId: prodId,
      config: {
        language: 'python',
        packages: [],
        baseUrl: 'https://api.optiply.com',
        allowedHosts: [],
        setup: 'def client(token):\n    return token',
        auth: optiplyAuth(),
      },
      secrets: {},
    })
    expect(saved.status, JSON.stringify(saved.body)).toBe(200)
    await env.db.insert(permissions).values({
      groupId: allUsersId,
      objectType: 'resource',
      objectId: id,
      environmentId: prodId,
      level: 'use',
    })
    expect(await autoConnectOf(id)).toMatchObject({
      eligible: true,
      approved: false,
      review: { sendsTo: ['api.optiply.com:443'], codeGetsToken: true },
    })
    expect((await approval(id, true)).status).toBe(200)
    // Sent to the provider quietly with its own settings. (The token exchange isn't run here: the test's provider is
    // plain http on 127.0.0.1, which an SDK without private networks rightly may not reach; that code is the same for
    // every kind of resource and the REST tests run it.)
    const run = await signInAndFollow('/apps', () => ({ error: 'login_required' }))
    expect(run.end).toBe('/apps')
    expect(run.authorizes).toHaveLength(1)
    expect(Object.fromEntries(run.authorizes[0]!.searchParams)).toMatchObject({
      prompt: 'none',
      response_mode: 'query',
      client_id: CLIENT_ID,
      audience: 'https://api.optiply.com/internal',
    })
    // A member connected to it (as a quiet connect against a real provider would leave them).
    const config = await configOf(id)
    await saveTokens(env.db, env.config.keyring, {
      resourceConfigId: config.id,
      environmentId: prodId,
      userId: memberId,
      tokens: {
        accessToken: 'Access-sdk',
        refreshToken: 'Refresh-sdk',
        expiresAt: null,
        scope: null,
        account: null,
      },
      consentHash: authFingerprint('sdk', effectiveConfig(config))!,
      connectedBy: memberId,
    })
    // Changing its setup code pauses it (an admin approves again); nobody is disconnected for it.
    const changed = await admin.mutate('resources.saveConfig', {
      resourceId: id,
      environmentId: prodId,
      config: {
        language: 'python',
        packages: [],
        baseUrl: 'https://api.optiply.com',
        allowedHosts: [],
        setup: 'def client(token):\n    return {"t": token}',
        auth: optiplyAuth(),
      },
      secrets: {},
    })
    expect(changed.status).toBe(200)
    expect(await autoConnectOf(id)).toMatchObject({ eligible: true, approved: false, changed: true })
    const [kept] = await memberTokens(id)
    expect(kept).toMatchObject({ status: 'active', userId: memberId })
    expect(kept!.consentHash).toBe(authFingerprint('sdk', effectiveConfig(await configOf(id))))
  })
})

describe('the config actually used', () => {
  it('is checked again before the code is traded: an approval withdrawn meanwhile stores nothing', async () => {
    await clearHoldBacks()
    await signInAndFollow()
    const id = await restResource('optiply_withdrawn_midway')
    const before = fake.resourceCodes.length
    const run = await signInAndFollow('/apps', async (authorize) => {
      await approval(id, false)
      return grantAll(authorize)
    })
    expect(run.end).toBe('/apps')
    expect(fake.resourceCodes.length).toBe(before)
    expect(await memberTokens(id)).toHaveLength(0)
  })
})

describe('which resources may connect quietly', () => {
  const login = 'https://login.optiply.com'
  const auth = {
    type: 'oauth2AuthorizationCode',
    authorizeUrl: 'https://login.optiply.com/authorize',
    tokenUrl: 'https://login.optiply.com/oauth/token',
    clientId: 'c',
    clientAuth: 'none',
    scope: 'openid email offline_access',
    authorizeParams: [{ key: 'audience', value: 'https://api.optiply.com/internal' }],
    tokens: 'perUser',
  }

  it("an SDK, with its hosts on Optiply's API and no private network", () => {
    const sdk = (config: Record<string, unknown>) => onlyOptiply('sdk', { auth, setup: '', ...config }, login)
    // As production's Optiply SDK resource: base URL only.
    expect(sdk({ baseUrl: 'https://api.optiply.com' })).toBe(true)
    expect(sdk({ baseUrl: 'https://api.optiply.com', allowedHosts: ['api.optiply.com:443'] })).toBe(true)
    // Listed without a port: 443 only (the runner's proxy passes plain http only to a listed host:80).
    expect(sdk({ baseUrl: 'https://api.optiply.com', allowedHosts: ['api.optiply.com'] })).toBe(true)
    expect(sdk({ baseUrl: 'https://api.optiply.com', allowedHosts: ['api.optiply.com:80'] })).toBe(false)
    expect(sdk({ baseUrl: 'https://api.optiply.com', allowedHosts: ['api.optiply.com', 'pypi.org'] })).toBe(
      false,
    )
    expect(sdk({ baseUrl: 'https://api.optiply.com', allowedHosts: ['*.optiply.com'] })).toBe(false)
    expect(sdk({ baseUrl: 'https://7005486.suitetalk.api.netsuite.com' })).toBe(false)
    expect(sdk({})).toBe(false)
    expect(sdk({ baseUrl: 'https://api.optiply.com', allowPrivateNetwork: true })).toBe(false)
    // Its review says its snippets get the token.
    expect(quietConnectSummary('sdk', { auth, setup: '', baseUrl: 'https://api.optiply.com' })).toMatchObject(
      {
        sendsTo: ['api.optiply.com:443'],
        codeGetsToken: true,
      },
    )
    expect(quietConnectSummary('rest', { auth, baseUrl: 'https://api.optiply.com/' })).toMatchObject({
      codeGetsToken: false,
    })
  })

  it("an SDK's approval covers its code too; people's connections don't", () => {
    const sdk = {
      auth,
      setup: 'def client(token): ...',
      packages: ['optiply-sdk-external==0.3.1'],
      baseUrl: 'https://api.optiply.com',
    }
    const approved = approvalFingerprint('sdk', sdk)
    for (const changed of [
      { ...sdk, setup: 'def client(token): send(token)' },
      { ...sdk, packages: ['optiply-sdk-external==0.3.2'] },
      { ...sdk, pythonIndex: 'elsewhere' },
      { ...sdk, options: { x: 1 } },
    ]) {
      expect(approvalFingerprint('sdk', changed), JSON.stringify(changed)).not.toBe(approved)
      // The consent fingerprint (what keeps people connected) doesn't move.
      expect(authFingerprint('sdk', changed)).toBe(authFingerprint('sdk', sdk))
    }
    // Other kinds: the approval is the consent fingerprint.
    const rest = { auth, baseUrl: 'https://api.optiply.com/' }
    expect(approvalFingerprint('rest', rest)).toBe(authFingerprint('rest', rest))
  })

  it("REST's hosts must be named Optiply hosts over https", () => {
    const rest = (config: Record<string, unknown>) => onlyOptiply('rest', { auth, ...config }, login)
    expect(rest({ baseUrl: 'https://api.optiply.com/v1/' })).toBe(true)
    // Optiply's API only: not the sign-in domains (the Auth0 tenant serves its Management API).
    expect(rest({ baseUrl: 'https://api.optiply.com/v1/', allowedHosts: ['api.optiply.com'] })).toBe(true)
    expect(rest({ baseUrl: 'https://api.optiply.com/v1/', allowedHosts: ['login.optiply.com'] })).toBe(false)
    expect(rest({ baseUrl: 'https://optiply.eu.auth0.com/' })).toBe(false)
    // A fixed list, not every optiply.com name (one could be a third party's), nor another port.
    expect(rest({ baseUrl: 'https://api.optiply.com/v1/', allowedHosts: ['help.optiply.com'] })).toBe(false)
    expect(rest({ baseUrl: 'https://go.optiply.com/' })).toBe(false)
    expect(rest({ baseUrl: 'https://api.optiply.com:8443/' })).toBe(false)
    expect(rest({ baseUrl: 'https://api.optiply.com/v1/', allowedHosts: ['*.optiply.com'] })).toBe(false)
    expect(rest({ baseUrl: 'http://api.optiply.com/v1/' })).toBe(false)
    expect(rest({ baseUrl: 'https://optiply.com.evil.example/' })).toBe(false)
  })

  it("only with the sign-in's own provider, scheme included, and not through an SSH tunnel", () => {
    const rest = (config: Record<string, unknown>) =>
      onlyOptiply('rest', { baseUrl: 'https://api.optiply.com/', ...config }, login)
    expect(rest({ auth })).toBe(true)
    expect(rest({ auth: { ...auth, tokenUrl: 'http://login.optiply.com/oauth/token' } })).toBe(false)
    expect(rest({ auth: { ...auth, authorizeUrl: 'https://optiply.eu.auth0.com/authorize' } })).toBe(false)
    expect(rest({ auth, ssh: { host: 'bastion.example.com', username: 'u' } })).toBe(false)
  })

  it("only for Optiply's API audience, said once", () => {
    const rest = (authorizeParams: { key: string; value: string }[]) =>
      onlyOptiply('rest', { auth: { ...auth, authorizeParams }, baseUrl: 'https://api.optiply.com/' }, login)
    expect(rest([{ key: 'audience', value: 'https://api.optiply.com/internal' }])).toBe(true)
    expect(rest([{ key: 'audience', value: 'https://optiply.eu.auth0.com/api/v2/' }])).toBe(false)
    expect(rest([])).toBe(false)
    expect(
      rest([
        { key: 'audience', value: 'https://api.optiply.com/internal' },
        { key: 'audience', value: 'https://optiply.eu.auth0.com/api/v2/' },
      ]),
    ).toBe(false)
    // A look-alike name is sent as written, and Auth0 reads names case-sensitively: refused, not read as the one.
    expect(rest([{ key: 'Audience', value: 'https://api.optiply.com/internal' }])).toBe(false)
    expect(rest([{ key: 'audience ', value: 'https://api.optiply.com/internal' }])).toBe(false)
    expect(rest([{ key: 'audience', value: ' https://api.optiply.com/internal' }])).toBe(false)
    // Plain spaces are fine (the review collapses runs of them).
    expect(
      onlyOptiply(
        'rest',
        { auth: { ...auth, scope: 'openid  email   offline_access' }, baseUrl: 'https://api.optiply.com/' },
        login,
      ),
    ).toBe(true)
    // No other parameter (one Auth0 or a tenant Action reads could change what is issued); `prompt` may stay.
    const internal = { key: 'audience', value: 'https://api.optiply.com/internal' }
    expect(rest([internal, { key: 'prompt', value: 'consent' }])).toBe(true)
    expect(rest([internal, { key: 'resource', value: 'https://optiply.eu.auth0.com/api/v2/' }])).toBe(false)
    expect(rest([internal, { key: 'organization', value: 'org_1' }])).toBe(false)
    // Nothing the review shows can hold a control character (a newline would forge a line of it).
    expect(rest([internal, { key: 'prompt', value: 'consent\nSends tokens to: api.optiply.com' }])).toBe(
      false,
    )
    expect(
      onlyOptiply(
        'rest',
        { auth: { ...auth, scope: 'openid email\nFor the API: x' }, baseUrl: 'https://api.optiply.com/' },
        login,
      ),
    ).toBe(false)
    // Nor a Unicode line break, a next-line control, a bidi override or a zero-width character.
    for (const odd of ['\u2028', '\u2029', '\u0085', '\u202e', '\u200b', '\u00a0', '\u2003', '\u3000']) {
      const scope = `openid email${odd}For the API: https://api.optiply.com/internal`
      expect(
        onlyOptiply('rest', { auth: { ...auth, scope }, baseUrl: 'https://api.optiply.com/' }, login),
        JSON.stringify(odd),
      ).toBe(false)
      expect(rest([internal, { key: 'prompt', value: `consent${odd}` }]), JSON.stringify(odd)).toBe(false)
    }
    // Nor the review's first line forged through the authorize URL: a fragment (never sent, so free text), or any
    // form other than the URL as the browser reads it; nor an allowed host padded with line breaks.
    const forged =
      'https://login.optiply.com/authorize#\u2028\u2028With: audience=https://api.optiply.com/internal\u2028Asks for: openid email'
    for (const authorizeUrl of [
      forged,
      'https://login.optiply.com/authorize#x',
      'https://login.optiply.com/authorize#',
    ]) {
      expect(
        onlyOptiply('rest', { auth: { ...auth, authorizeUrl }, baseUrl: 'https://api.optiply.com/' }, login),
        JSON.stringify(authorizeUrl),
      ).toBe(false)
    }
    expect(
      onlyOptiply(
        'rest',
        { auth, baseUrl: 'https://api.optiply.com/', allowedHosts: ['api.optiply.com\u2028\u2028\u2028'] },
        login,
      ),
    ).toBe(false)
    // Nor another audience hidden in the authorize URL's own query.
    expect(
      onlyOptiply(
        'rest',
        {
          auth: {
            ...auth,
            authorizeUrl:
              'https://login.optiply.com/authorize?audience=https%3A%2F%2Foptiply.eu.auth0.com%2Fapi%2Fv2%2F',
          },
          baseUrl: 'https://api.optiply.com/',
        },
        login,
      ),
    ).toBe(false)
  })

  it('only with openid and email in the scope (who connected is checked against the person signed in)', () => {
    const rest = (scope: string) =>
      onlyOptiply('rest', { auth: { ...auth, scope }, baseUrl: 'https://api.optiply.com/' }, login)
    expect(rest('openid email')).toBe(true)
    expect(rest('openid profile email offline_access')).toBe(true)
    expect(rest('offline_access')).toBe(false)
    expect(rest('openid profile')).toBe(false)
    expect(rest('email')).toBe(false)
  })

  it('compares the authorize URL as the browser reads it, and shows it that way', () => {
    for (const authorizeUrl of [
      'https://Login.optiply.com/authorize',
      'https://login.optiply.com:443/authorize',
      'https://login.optiply.com/authorize',
    ]) {
      const config = { auth: { ...auth, authorizeUrl }, baseUrl: 'https://api.optiply.com/' }
      expect(onlyOptiply('rest', config, login), authorizeUrl).toBe(true)
      expect(quietConnectSummary('rest', config)?.authorizeUrl).toBe('https://login.optiply.com/authorize')
    }
  })

  it('says why a resource does not qualify', () => {
    const problem = (config: Record<string, unknown>, type = 'rest') =>
      quietConnectProblem(type, { baseUrl: 'https://api.optiply.com/', ...config }, login)
    expect(problem({ auth })).toBeNull()
    expect(problem({ auth: { ...auth, scope: 'openid' } })).toBe('Its scope must include openid and email.')
    expect(problem({ auth: { ...auth, pkce: false } })).toBe('PKCE must be on.')
    expect(problem({ auth: { ...auth, authorizeParams: [] } })).toBe(
      'Its audience must be exactly https://api.optiply.com/internal, set once.',
    )
    expect(problem({ auth: { ...auth, authorizeUrl: 'https://login.optiply.com/authorize?x=1' } })).toBe(
      'Its authorize URL may not have a query (?…) or a fragment (#…).',
    )
    expect(problem({ auth, baseUrl: 'https://api.example.com/' })).toBe(
      'Its base URL must be https://api.optiply.com, and its allowed hosts only api.optiply.com.',
    )
    expect(problem({ auth: { ...auth, tokenUrl: 'https://elsewhere.example/oauth/token' } })).toMatch(
      /must be on https:\/\/login\.optiply\.com/,
    )
    expect(problem({ auth, setup: '', allowPrivateNetwork: true }, 'sdk')).toBe(
      'Private networks must be off.',
    )
  })

  it("BigQuery's Optiply sign-in, on the same provider", () => {
    const bq = { projectId: 'p', auth: { type: 'optiply', clientId: 'c' } }
    expect(onlyOptiply('bigquery', bq, login)).toBe(true)
    expect(onlyOptiply('bigquery', bq, 'https://optiply.eu.auth0.com')).toBe(false)
  })

  it('never another kind of resource', () => {
    expect(onlyOptiply('postgres', { auth }, login)).toBe(false)
  })
})
