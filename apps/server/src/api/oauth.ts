import { buildAuthorizeUrl, ConnectorError, createPkce, createState, exchangeCode } from '@ow/connectors'
import { scrubSecrets } from '@ow/crypto'
import { type Db, oauthAutoConnectOptouts } from '@ow/db'
import { and, eq } from 'drizzle-orm'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { recordAudit } from '../audit'
import { safeNextPath } from '../auth/next-path'
import { lookupSession, SESSION_COOKIE, type SessionUser } from '../auth/sessions'
import type { Config } from '../config'
import {
  autoConnectTargets,
  clearQuietHoldBack,
  deferQuietConnect,
  quietConnectAllowed,
  signInOriginOf,
} from '../services/auto-connect'
import {
  AUTO_CONNECT_COOKIE,
  AUTO_CONNECT_MAX,
  type AutoConnectChain,
  type ConnectResult,
  connectTarget,
  OAuthConnectError,
  oauthRedirectUri,
  PENDING_COOKIE_PATH,
  PENDING_MAX_AGE_S,
  type PendingConnect,
  pendingCookieName,
  resultPage,
} from '../services/oauth-connect'
import { authFingerprint, saveTokens } from '../services/oauth-tokens'
import { effectiveConfig } from '../services/resources'

const StartQuery = z.object({
  resourceId: z.string().uuid(),
  environmentId: z.string().uuid(),
  account: z.enum(['shared', 'mine']).default('shared'),
  /** Connecting one's own account from an app whose resource the person has no access to. */
  appId: z.string().uuid().optional(),
})

const CallbackQuery = z.object({
  state: z.string().min(1).max(200),
  code: z.string().min(1).max(4096).optional(),
  error: z.string().max(200).optional(),
  error_description: z.string().max(1000).optional(),
})

/** The token exchange gets this long. */
const EXCHANGE_TIMEOUT_MS = 15_000

/**
 * Connecting an account to a REST resource with the OAuth 2.0 authorization code: the browser opens
 * `/api/oauth/start` (in a popup), which sends it to the provider's consent screen; the provider sends it back to
 * `/api/oauth/callback`, which trades the code for tokens, stores them and ends on a page telling the opener how
 * it went. State and the PKCE verifier live in a short-lived signed cookie bound to the person who started.
 */
export const oauthApi: FastifyPluginAsync<{ db: Db; config: Config }> = async (app, { db, config }) => {
  const redirectUri = oauthRedirectUri(config)
  const cookieOptions = {
    path: PENDING_COOKIE_PATH,
    httpOnly: true,
    // Lax: the provider's redirect back is a top-level GET navigation, which carries it.
    sameSite: 'lax' as const,
    secure: config.secureCookies,
  }

  const finish = (reply: FastifyReply, status: number, result: ConnectResult) =>
    reply
      .code(status)
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .type('text/html; charset=utf-8')
      .send(resultPage(config, result))

  const signedIn = (req: FastifyRequest): Promise<SessionUser | null> =>
    lookupSession(db, req.cookies[SESSION_COOKIE])

  /** Whether this connect target may be connected quietly (its tokens only reach Optiply, an admin approved it). */
  const mayConnectQuietly = (target: {
    resource: { type: string }
    config: Parameters<typeof quietConnectAllowed>[1]
  }) => {
    const origin = config.oidcEnabled ? signInOriginOf(config.OIDC_ISSUER) : undefined
    return !!origin && quietConnectAllowed(target.resource.type, target.config, origin)
  }

  /**
   * Sends the browser to the provider for one account, keeping state and the PKCE verifier in the pending cookie.
   * `silent`: a quiet connect after signing in (`prompt=none`), whose callback goes on with the chain.
   */
  async function beginConnect(
    reply: FastifyReply,
    user: SessionUser,
    input: z.output<typeof StartQuery>,
    silent = false,
    state = createState(),
  ) {
    const target = await connectTarget(db, config.keyring, user, input)
    // Checked again on the config actually used: it may have changed since the chain listed it.
    if (silent && !mayConnectQuietly(target)) {
      throw new OAuthConnectError(400, 'This resource no longer connects accounts automatically')
    }
    const pkce = target.auth.pkce ? createPkce() : undefined
    const pending: PendingConnect = {
      state,
      ...(pkce && { verifier: pkce.verifier }),
      resourceId: input.resourceId,
      environmentId: input.environmentId,
      account: input.account,
      ...(input.appId && { appId: input.appId }),
      userId: user.id,
      consent: authFingerprint(target.resource.type, effectiveConfig(target.config))!,
      ...(silent && { silent: true as const }),
    }
    reply.setCookie(pendingCookieName(state), JSON.stringify(pending), {
      ...cookieOptions,
      maxAge: PENDING_MAX_AGE_S,
      signed: true,
    })
    const url = buildAuthorizeUrl(target.auth, {
      redirectUri,
      state,
      ...(pkce && { codeChallenge: pkce.challenge }),
      ...(silent && { prompt: 'none' as const }),
    })
    return reply.header('cache-control', 'no-store').redirect(url.toString())
  }

  app.get('/api/oauth/start', async (req, reply) => {
    const query = StartQuery.safeParse(req.query)
    if (!query.success) return finish(reply, 400, { ok: false, message: 'The connect link is incomplete' })
    const ids = { resourceId: query.data.resourceId, environmentId: query.data.environmentId }
    const user = await signedIn(req)
    if (!user) return finish(reply, 401, { ok: false, message: 'Sign in first, then connect again', ...ids })

    try {
      return await beginConnect(reply, user, query.data)
    } catch (err) {
      if (err instanceof OAuthConnectError)
        return finish(reply, err.status, { ok: false, message: err.message, ...ids })
      throw err
    }
  })

  const autoCookieOptions = { ...cookieOptions, maxAge: PENDING_MAX_AGE_S, signed: true }

  /** The chain the sign-in started (only it starts one), from its signed cookie. */
  function readChain(req: FastifyRequest): AutoConnectChain | undefined {
    const raw = req.cookies[AUTO_CONNECT_COOKIE]
    const unsigned = raw ? req.unsignCookie(raw) : undefined
    try {
      const chain =
        unsigned?.valid && unsigned.value ? (JSON.parse(unsigned.value) as AutoConnectChain) : undefined
      return chain && typeof chain.userId === 'string' && Array.isArray(chain.tried) ? chain : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The chain's quiet connect this callback answers (by its state), if it is one: only then does the callback go back
   * to the chain. A manual Connect's callback never does, even with a chain cookie left over.
   */
  function chainAnswer(req: FastifyRequest): { userId: string; configId: string } | undefined {
    const state = (req.query as { state?: unknown } | undefined)?.state
    const chain = readChain(req)
    if (typeof state !== 'string' || !chain?.current || chain.current.state !== state) return undefined
    return { userId: chain.userId, configId: chain.current.configId }
  }

  /** Back to the chain after a quiet connect; one that failed is held back a day (`deferQuietConnect`). */
  async function backToChain(req: FastifyRequest, reply: FastifyReply, failed: boolean) {
    const answer = failed ? chainAnswer(req) : undefined
    if (answer) {
      try {
        await deferQuietConnect(db, answer.userId, answer.configId)
      } catch (err) {
        req.log.error({ err }, 'Holding back a failed connect after sign-in failed')
      }
    }
    return reply.header('cache-control', 'no-store').redirect('/api/oauth/auto')
  }

  /**
   * Connecting the person's own accounts after signing in (session 67): each call connects the next account
   * `autoConnectTargets` lists and this chain hasn't tried (a quiet connect, whose callback comes back here), then
   * ends on the page the person opened. Each account is tried once per chain, whatever came of it; the chain (who,
   * where it ends, what it tried) lives in a signed cookie of its own.
   */
  app.get('/api/oauth/auto', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const user = await signedIn(req)
    if (!user) return reply.redirect('/login')

    const chain = readChain(req)
    if (!chain || chain.userId !== user.id) {
      reply.clearCookie(AUTO_CONNECT_COOKIE, cookieOptions)
      return reply.redirect('/')
    }
    const done = () => {
      reply.clearCookie(AUTO_CONNECT_COOKIE, cookieOptions)
      return reply.redirect(safeNextPath(chain.next, config.PUBLIC_URL) ?? '/')
    }
    if (!config.oidcEnabled || (chain.sent ?? 0) >= AUTO_CONNECT_MAX) return done()

    let targets: Awaited<ReturnType<typeof autoConnectTargets>>
    try {
      targets = await autoConnectTargets(db, config.keyring, user, config.OIDC_ISSUER)
    } catch (err) {
      // Never in the way of signing in.
      req.log.error({ err }, 'Listing the accounts to connect after sign-in failed')
      return done()
    }
    const tried = new Set(chain.tried)
    for (const target of targets) {
      if (tried.has(target.configId)) continue
      chain.tried.push(target.configId)
      const state = createState()
      chain.current = { state, configId: target.configId }
      // Counted as going to the provider; taken back if it fails before (the cookie is set again, or cleared, after).
      chain.sent = (chain.sent ?? 0) + 1
      reply.setCookie(AUTO_CONNECT_COOKIE, JSON.stringify(chain), autoCookieOptions)
      try {
        // Held back before the browser goes: a provider that never sends it back (its own error page, an outage)
        // doesn't catch every sign-in. A quiet connect that works clears it.
        await deferQuietConnect(db, user.id, target.configId)
        return await beginConnect(
          reply,
          user,
          { resourceId: target.resourceId, environmentId: target.environmentId, account: 'mine' },
          true,
          state,
        )
      } catch (err) {
        chain.sent -= 1
        await deferQuietConnect(db, user.id, target.configId).catch((deferErr: unknown) =>
          req.log.error({ err: deferErr }, 'Holding back a failed connect after sign-in failed'),
        )
        // Whatever it is (a config whose secrets won't decrypt, a database blip), the chain goes on.
        if (err instanceof OAuthConnectError) {
          req.log.info(
            { resourceId: target.resourceId, reason: err.message },
            'Skipped connecting after sign-in',
          )
        } else {
          req.log.error({ err, resourceId: target.resourceId }, 'Connecting after sign-in failed')
        }
      }
    }
    return done()
  })

  app.get('/api/oauth/callback', async (req, reply) => {
    const flow = { silent: false }
    try {
      return await callback(req, reply, flow)
    } catch (err) {
      // A quiet connect after signing in never ends on an error page: the chain goes on.
      if (!flow.silent && !chainAnswer(req)) throw err
      req.log.error({ err }, 'Connecting after sign-in failed')
      return backToChain(req, reply, true)
    }
  })

  /** The provider's answer: stores the tokens; `flow.silent` is set once the pending connect is known to be quiet. */
  async function callback(req: FastifyRequest, reply: FastifyReply, flow: { silent: boolean }) {
    const query = CallbackQuery.safeParse(req.query)
    if (!query.success) {
      // The chain's quiet connect with an answer we can't read (an over-long error description): the chain goes on.
      if (chainAnswer(req)) return backToChain(req, reply, true)
      return finish(reply, 400, { ok: false, message: 'The provider sent back an incomplete answer' })
    }
    const { state } = query.data

    // The cookie is single-use: cleared whatever happens next.
    const name = pendingCookieName(state)
    const raw = req.cookies[name]
    reply.clearCookie(name, cookieOptions)
    const unsigned = raw ? req.unsignCookie(raw) : undefined
    let pending: PendingConnect | undefined
    try {
      pending = unsigned?.valid && unsigned.value ? (JSON.parse(unsigned.value) as PendingConnect) : undefined
    } catch {
      pending = undefined
    }
    if (!pending || pending.state !== state) {
      // The chain's quiet connect whose cookie got lost: the chain goes on rather than ending on this page.
      if (chainAnswer(req)) return backToChain(req, reply, true)
      return finish(reply, 400, {
        ok: false,
        message: 'This sign-in expired or was started elsewhere. Connect again.',
      })
    }
    const ids = {
      resourceId: pending.resourceId,
      environmentId: pending.environmentId,
      account: pending.account,
    }
    // A quiet connect after signing in shows no page: whatever came of it, the chain goes on to the next account.
    const silent = pending.silent === true
    flow.silent = silent
    const end = (status: number, result: ConnectResult) => {
      if (!silent) return finish(reply, status, result)
      req.log[result.ok ? 'info' : 'warn'](
        { resourceId: pending.resourceId, ok: result.ok, reason: result.ok ? undefined : result.message },
        'Connect after sign-in',
      )
      return backToChain(req, reply, !result.ok)
    }

    const user = await signedIn(req)
    if (!user || user.id !== pending.userId) {
      return end(401, {
        ok: false,
        message: 'Sign in as the person who started connecting, then connect again',
        ...ids,
      })
    }
    if (query.data.error) {
      const declined = query.data.error === 'access_denied'
      const detail = query.data.error_description ? `: ${query.data.error_description}` : ''
      return end(400, {
        ok: false,
        message: declined
          ? 'Access was declined at the provider'
          : `The provider refused (${query.data.error}${detail})`,
        ...ids,
      })
    }
    if (!query.data.code) return end(400, { ok: false, message: 'The provider sent no code', ...ids })

    let target: Awaited<ReturnType<typeof connectTarget>>
    try {
      // Checked again: access or settings may have changed while the consent screen was open.
      target = await connectTarget(db, config.keyring, user, pending)
    } catch (err) {
      if (err instanceof OAuthConnectError)
        return end(err.status, { ok: false, message: err.message, ...ids })
      throw err
    }
    const consent = authFingerprint(target.resource.type, effectiveConfig(target.config))!
    if (consent !== pending.consent) {
      return end(400, {
        ok: false,
        message: "The resource's OAuth settings changed while you were signing in. Connect again.",
        ...ids,
      })
    }

    // And once more before the code is traded for tokens, on the config they'd be stored for.
    if (silent && !mayConnectQuietly(target)) {
      return end(400, {
        ok: false,
        message: 'This resource no longer connects accounts automatically',
        ...ids,
      })
    }

    let tokens: Awaited<ReturnType<typeof exchangeCode>>
    try {
      tokens = await exchangeCode(
        target.auth,
        target.clientSecret,
        { code: query.data.code, redirectUri, ...(pending.verifier && { codeVerifier: pending.verifier }) },
        { signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS), allowPrivateNetwork: target.allowPrivateNetwork },
      )
    } catch (err) {
      const secrets = [target.clientSecret, query.data.code].filter((s): s is string => !!s)
      const message =
        err instanceof ConnectorError
          ? scrubSecrets(err.message, secrets)
          : (err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError'
            ? 'The provider took too long to answer'
            : 'The provider could not be reached'
      req.log.warn({ resourceId: target.resource.id, message }, 'OAuth code exchange failed')
      return end(502, { ok: false, message, ...ids })
    }

    // A quiet connect takes whatever account the provider's session is: kept only when it's the person signed in
    // (the ID token's verified email, not a display name), not a second login (a test or support account) in the same
    // browser.
    if (silent && tokens.verifiedEmail?.trim().toLowerCase() !== user.email.trim().toLowerCase()) {
      return end(400, { ok: false, message: 'The provider connected a different account', ...ids })
    }
    // Connected by hand: the person wants it again, so signing in may connect it again.
    if (!silent && target.userId !== null) {
      await db
        .delete(oauthAutoConnectOptouts)
        .where(
          and(
            eq(oauthAutoConnectOptouts.userId, target.userId),
            eq(oauthAutoConnectOptouts.resourceConfigId, target.config.id),
          ),
        )
    }
    await saveTokens(db, config.keyring, {
      resourceConfigId: target.config.id,
      environmentId: target.config.environmentId,
      userId: target.userId,
      tokens,
      consentHash: consent,
      connectedBy: user.id,
    })
    if (silent && target.userId !== null) await clearQuietHoldBack(db, target.userId, target.config.id)
    await recordAudit(db, {
      actorUserId: user.id,
      action: 'resource.oauth_connected',
      objectType: 'resource',
      objectId: target.resource.id,
      environmentId: target.config.environmentId,
      metadata: {
        account: target.userId === null ? 'shared' : 'user',
        ...(silent && { automatic: true }),
        provider: target.auth.provider,
        connectedAccount: tokens.account,
        scope: tokens.scope,
      },
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    })
    return end(200, {
      ok: true,
      message: tokens.account
        ? `Connected as ${tokens.account}. You can close this window.`
        : 'Connected. You can close this window.',
      ...ids,
    })
  }
}
