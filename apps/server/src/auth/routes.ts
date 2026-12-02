import { OPTIPLY_LOGIN_URLS } from '@ow/connectors'
import { type Db, users } from '@ow/db'
import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import * as oidc from 'openid-client'
import { z } from 'zod'
import { recordAudit } from '../audit'
import { type Config, isGoogle } from '../config'
import { autoConnectTargets } from '../services/auto-connect'
import {
  AUTO_CONNECT_COOKIE,
  type AutoConnectChain,
  autoConnectCookieOptions,
  PENDING_MAX_AGE_S,
} from '../services/oauth-connect'
import { notifyAdminsOfRequest, provisionUser, SignInRefused, signInDecision } from '../services/users'
import { safeNextPath } from './next-path'
import { verifyPassword } from './password'
import { createSession, deleteSession, lookupSession, SESSION_COOKIE } from './sessions'

const OIDC_STATE_COOKIE = 'ow_oidc'

const LocalLoginBody = z.object({ email: z.string().email(), password: z.string().min(1).max(500) })

/**
 * OIDC discovery is lazy and memoized so the API boots even when the IdP is unreachable. Without a client secret it's
 * a public client (Auth0's single-page app, session 58): the code exchange is protected by PKCE alone.
 */
function oidcClient(config: Config) {
  let discovered: Promise<oidc.Configuration> | undefined
  return () => {
    discovered ??= oidc
      .discovery(
        new URL(config.OIDC_ISSUER),
        config.OIDC_CLIENT_ID!,
        config.OIDC_CLIENT_SECRET || undefined,
        config.OIDC_CLIENT_SECRET ? undefined : oidc.None(),
        config.OIDC_ALLOW_HTTP ? { execute: [oidc.allowInsecureRequests] } : undefined,
      )
      .catch((err) => {
        discovered = undefined
        throw err
      })
    return discovered
  }
}

/**
 * Where signing out sends the browser so the provider's own session ends too (else Sign in lets the person straight
 * back in): its end_session_endpoint (OIDC RP-initiated logout), or Auth0's /v2/logout (an `*.auth0.com` tenant, or
 * one of Optiply's own Auth0 domains: login.optiply.com doesn't advertise an end_session_endpoint); none for Google.
 */
export async function providerLogoutUrl(
  config: Pick<Config, 'OIDC_ISSUER' | 'OIDC_CLIENT_ID' | 'PUBLIC_URL'>,
  getOidc: () => Promise<oidc.Configuration>,
): Promise<string | null> {
  if (isGoogle(config.OIDC_ISSUER)) return null
  // The site's root (it sends a signed-out person on to /login): what Auth0 apps allow as their logout URL.
  const returnTo = new URL('/', config.PUBLIC_URL).toString()
  try {
    const client = await getOidc()
    if (client.serverMetadata().end_session_endpoint) {
      return oidc
        .buildEndSessionUrl(client, { client_id: config.OIDC_CLIENT_ID!, post_logout_redirect_uri: returnTo })
        .toString()
    }
  } catch {
    // The provider unreachable: its session stays, ours is gone anyway.
    return null
  }
  if (isAuth0(config.OIDC_ISSUER)) {
    const url = new URL('/v2/logout', config.OIDC_ISSUER)
    url.searchParams.set('client_id', config.OIDC_CLIENT_ID!)
    url.searchParams.set('returnTo', returnTo)
    return url.toString()
  }
  return null
}

/** An Auth0 tenant: by its Auth0 name, or one of Optiply's Auth0 sign-in domains (a custom domain, login.optiply.com). */
function isAuth0(issuer: string): boolean {
  const url = new URL(issuer)
  if (/\.auth0\.com$/.test(url.hostname)) return true
  return url.protocol === 'https:' && OPTIPLY_LOGIN_URLS.some((known) => new URL(known).host === url.host)
}

export async function authRoutes(app: FastifyInstance, opts: { db: Db; config: Config }) {
  const { db, config } = opts
  // Where the provider sends the browser back: our own path, or the site's root where the provider's app allows only
  // that (Optiply's Auth0 app, session 58); there a request with `code` and `state` is the sign-in coming back.
  const callbackPath = config.OIDC_CALLBACK_PATH
  const redirectUri = new URL(callbackPath, config.PUBLIC_URL).toString()
  /** The sign-in's state cookie goes where the callback is. */
  const stateCookiePath = callbackPath === '/' ? '/' : '/api/auth/oidc'
  const getOidc = config.oidcEnabled ? oidcClient(config) : undefined

  const cookieBase = {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: config.secureCookies,
  }

  const meta = (req: FastifyRequest) => ({ ip: req.ip, userAgent: req.headers['user-agent'] })

  async function startSession(req: FastifyRequest, reply: FastifyReply, userId: string, method: string) {
    const { token, expiresAt } = await createSession(db, userId, config.SESSION_TTL_HOURS, meta(req))
    reply.setCookie(SESSION_COOKIE, token, { ...cookieBase, expires: expiresAt })
    await recordAudit(db, { actorUserId: userId, action: 'auth.login', metadata: { method }, ...meta(req) })
    return token
  }

  /** Whether the person has own accounts to connect quietly after this sign-in; a failure never stops the sign-in. */
  async function hasAccountsToConnect(sessionToken: string): Promise<boolean> {
    try {
      const user = await lookupSession(db, sessionToken)
      if (!user) return false
      return (await autoConnectTargets(db, config.keyring, user, config.OIDC_ISSUER)).length > 0
    } catch (err) {
      app.log.error({ err }, 'Listing the accounts to connect after sign-in failed')
      return false
    }
  }

  app.get('/api/auth/oidc/start', async (req, reply) => {
    if (!getOidc) return reply.code(404).send({ error: 'SSO is not configured' })
    // The page they opened, to go back to after signing in; kept in the signed state cookie, not sent to the provider.
    const next = safeNextPath((req.query as { next?: unknown }).next, config.PUBLIC_URL)
    const client = await getOidc()
    const verifier = oidc.randomPKCECodeVerifier()
    const state = oidc.randomState()
    const nonce = oidc.randomNonce()
    const url = oidc.buildAuthorizationUrl(client, {
      redirect_uri: redirectUri,
      scope: 'openid email profile',
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state,
      nonce,
      // Google's hint (its account picker shows the domain's); the domain is still verified on the callback.
      ...(isGoogle(config.OIDC_ISSUER) && { hd: config.OIDC_ALLOWED_DOMAIN, prompt: 'select_account' }),
    })
    reply.setCookie(OIDC_STATE_COOKIE, JSON.stringify({ verifier, state, nonce, next }), {
      ...cookieBase,
      path: stateCookiePath,
      maxAge: 600,
      signed: true,
    })
    return reply.redirect(url.toString())
  })

  async function oidcCallback(req: FastifyRequest, reply: FastifyReply) {
    if (!getOidc) return reply.code(404).send({ error: 'SSO is not configured' })
    // The page they opened (from the state cookie): where a sign-in ends, and kept on the sign-in page's messages so
    // its Sign in again still goes back there.
    let next: string | undefined
    const keepNext = (path: string) => (next ? `${path}&next=${encodeURIComponent(next)}` : path)
    const fail = (reason: string) => {
      req.log.warn({ reason }, 'OIDC login rejected')
      return reply.redirect(keepNext(`/login?error=${encodeURIComponent(reason)}`))
    }

    const raw = req.cookies[OIDC_STATE_COOKIE]
    reply.clearCookie(OIDC_STATE_COOKIE, { ...cookieBase, path: stateCookiePath })
    const unsigned = raw ? req.unsignCookie(raw) : undefined
    if (!unsigned?.valid || !unsigned.value) return fail('Login session expired, please try again')
    const saved = JSON.parse(unsigned.value) as {
      verifier: string
      state: string
      nonce: string
      next?: string
    }
    const { verifier, state, nonce } = saved
    next = safeNextPath(saved.next, config.PUBLIC_URL)

    let claims: oidc.IDToken | undefined
    try {
      const client = await getOidc()
      const currentUrl = new URL(req.url, config.PUBLIC_URL)
      const tokens = await oidc.authorizationCodeGrant(client, currentUrl, {
        pkceCodeVerifier: verifier,
        expectedState: state,
        expectedNonce: nonce,
        idTokenExpected: true,
      })
      claims = tokens.claims()
    } catch (err) {
      req.log.error({ err }, 'OIDC code exchange failed')
      return fail('Sign-in failed')
    }

    const email = typeof claims?.email === 'string' ? claims.email.toLowerCase() : undefined
    const domain = config.OIDC_ALLOWED_DOMAIN.toLowerCase()
    if (!claims || !email || claims.email_verified !== true) return fail('Your email address is not verified')
    // A first sign-in waits for an admin's approval (session 44: everyone new, the domain's people too). Who may get
    // in at all (the domain, or invited) is decided inside provisioning's lock, on the row it uses.
    let user: Awaited<ReturnType<typeof provisionUser>>
    try {
      user = await provisionUser(
        db,
        {
          email,
          name: typeof claims.name === 'string' ? claims.name : email,
          avatarUrl: typeof claims.picture === 'string' ? claims.picture : null,
          oidcSubject: claims.sub,
        },
        {
          status: 'pending',
          admit: (existing) =>
            signInDecision({
              email,
              domain,
              hd: typeof claims.hd === 'string' ? claims.hd : undefined,
              sub: claims.sub,
              existing,
            }),
        },
      )
    } catch (err) {
      if (err instanceof SignInRefused) return fail(err.message)
      throw err
    }
    if (user.disabled) return fail('Your account has been disabled')
    if (user.status === 'pending') {
      if (user.created) {
        await recordAudit(db, {
          actorUserId: user.id,
          action: 'user.requested',
          objectType: 'user',
          objectId: user.id,
          metadata: { email },
          ...meta(req),
        })
        notifyAdminsOfRequest(req.log, { email })
      }
      return reply.redirect(keepNext('/login?pending=1'))
    }
    if (user.status !== 'active') return fail('Your request to use Optiply Workflows was not approved')
    const sessionToken = await startSession(req, reply, user.id, 'oidc')
    // Their own accounts on resources signing in at the same provider connect now, quietly (session 67).
    // The chain starts here only, in its signed cookie: a link from elsewhere can't start one.
    if (await hasAccountsToConnect(sessionToken)) {
      const chain: AutoConnectChain = { userId: user.id, ...(next && { next }), tried: [] }
      reply.setCookie(AUTO_CONNECT_COOKIE, JSON.stringify(chain), {
        ...autoConnectCookieOptions(config),
        maxAge: PENDING_MAX_AGE_S,
        signed: true,
      })
      return reply.redirect('/api/oauth/auto')
    }
    return reply.redirect(next ?? '/')
  }

  app.get('/api/auth/oidc/callback', oidcCallback)
  if (callbackPath === '/') {
    // The provider comes back to the root: answered here, before the web app (its static files) would be.
    app.addHook('onRequest', async (req, reply) => {
      if (req.method !== 'GET') return
      const url = new URL(req.url, config.PUBLIC_URL)
      if (url.pathname !== '/' || !url.searchParams.has('state')) return
      if (!url.searchParams.has('code') && !url.searchParams.has('error')) return
      return oidcCallback(req, reply)
    })
  }

  app.post('/api/auth/local', async (req, reply) => {
    if (!config.LOCAL_LOGIN_ENABLED) return reply.code(404).send({ error: 'Local login is disabled' })
    const body = LocalLoginBody.safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Email and password are required' })

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, body.data.email.toLowerCase()))
      .limit(1)
    const ok =
      user?.passwordHash &&
      !user.disabledAt &&
      user.status === 'active' &&
      (await verifyPassword(body.data.password, user.passwordHash))
    if (!user || !ok) {
      await recordAudit(db, {
        actorUserId: null,
        action: 'auth.login_failed',
        metadata: { method: 'local', email: body.data.email },
        ...meta(req),
      })
      return reply.code(401).send({ error: 'Invalid email or password' })
    }
    await startSession(req, reply, user.id, 'local')
    return { ok: true }
  })

  app.post('/api/auth/logout', async (req, reply) => {
    await deleteSession(db, req.cookies[SESSION_COOKIE])
    reply.clearCookie(SESSION_COOKIE, cookieBase)
    // The browser goes on to the provider's sign-out (Auth0's), which comes back to /login.
    const redirect = getOidc ? await providerLogoutUrl(config, getOidc) : null
    return { ok: true, redirect }
  })
}
// Not encapsulated (what fastify-plugin marks): the root callback's hook above must see `GET /`, which the web app's
// static files answer outside this plugin. It acts only on `/` with `state` and `code` (or `error`).
;(authRoutes as unknown as Record<symbol, boolean>)[Symbol.for('skip-override')] = true
