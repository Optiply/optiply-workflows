import { createHash } from 'node:crypto'
import { httpConfigFor, sdkAllowedHosts } from '@ow/connectors'
import type { Keyring } from '@ow/crypto'
import {
  type Db,
  oauthAutoConnectOptouts,
  oauthTokens,
  type ResourceConfig,
  resourceConfigs,
  resources,
} from '@ow/db'
import { and, eq, isNotNull } from 'drizzle-orm'
import { AUTO_CONNECT_RETRY_MS } from './oauth-connect'
import { authFingerprint, renewable } from './oauth-tokens'
import { loadAccess } from './permissions'
import { effectiveConfig } from './resources'

/**
 * Connecting people's own accounts when they sign in (session 67): right after a sign-in through the provider, the
 * browser goes through the usual connect flow once per resource below, with `prompt=none`: the provider's session from
 * the sign-in answers at once, with no screen. What it can't answer without one (a sign-in, consent) is skipped; the
 * Connect button still works.
 */

/** One account to connect: a resource's config in one environment. */
export interface AutoConnectTarget {
  resourceId: string
  environmentId: string
  /** The config row, what a chain remembers having tried. */
  configId: string
}

/**
 * Where a quietly connected token may be sent: Optiply's API, and nothing else. Not every optiply.com name (one could be
 * a third party's, or a dangling DNS record), and not the sign-in domains: Optiply's Auth0 tenant
 * (optiply.eu.auth0.com) serves Auth0's Management API, which a token for another audience could act on.
 */
const OPTIPLY_TOKEN_HOSTS: ReadonlySet<string> = new Set(['api.optiply.com'])

/** The only authorize parameters a quiet connect may carry (exact names). */
const QUIET_PARAMS: ReadonlySet<string> = new Set(['audience', 'prompt'])

/**
 * What could forge or hide part of the admin's review: control characters (C0, C1 with U+0085, DEL), format
 * characters (bidi overrides, zero-width), the line and paragraph separators (U+2028, U+2029), and any space other
 * than the plain one (U+00A0, U+2003, U+3000…: the review collapses runs of plain spaces, not of these).
 */
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u

/** Where a quietly connected SDK's runner may connect: Optiply's API, https only. */
const SDK_TOKEN_HOSTS: ReadonlySet<string> = new Set(['api.optiply.com', 'api.optiply.com:443'])

/** The one API a quietly connected token may be for (Auth0's `audience`): Optiply's own. */
export const OPTIPLY_AUDIENCE = 'https://api.optiply.com/internal'

function optiplyHost(host: string): boolean {
  return OPTIPLY_TOKEN_HOSTS.has(host.trim().toLowerCase())
}

/** The sign-in provider's origin (scheme, host, port), what quiet connects' providers must have; undefined if none. */
export const signInOriginOf = (issuer: string | undefined) => originOf(issuer)

const originOf = (url: string | undefined) => {
  try {
    return url ? new URL(url).origin.toLowerCase() : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether the tokens of this config can only reach Optiply: the sign-in's own provider (authorize, token and
 * revocation URLs on its origin) and Optiply's API hosts. A quiet connect skips the click a person would otherwise make,
 * so a resource pointed elsewhere (a base URL, an allowed host) is never connected on its own. BigQuery's Optiply
 * sign-in sends the token only to Google STS, fixed in code. An SDK too (the user's choice, 2026-12-02), with its
 * hosts (the runner's allowed hosts, else the base URL's) on Optiply's API and no private network: its code snippets
 * get the person's token itself and can return it in any form, a risk the admin's review states before approving.
 */
export function onlyOptiply(type: string, config: Record<string, unknown>, signInOrigin: string): boolean {
  return quietConnectProblem(type, config, signInOrigin) === null
}

/**
 * Why this config can't be connected quietly (`onlyOptiply`), in words an admin can act on; null when it can. The
 * first rule it breaks, in the order below.
 */
export function quietConnectProblem(
  type: string,
  config: Record<string, unknown>,
  signInOrigin: string,
): string | null {
  // Not through an SSH tunnel (one end of it is whoever set it up), whatever its settings.
  if ((config as { ssh?: unknown }).ssh) return 'It goes through an SSH tunnel.'
  const http = httpConfigFor(type, config)
  if (http?.auth.type !== 'oauth2AuthorizationCode' || http.auth.tokens !== 'perUser') {
    return 'It doesn’t sign each person in with their own account (OAuth).'
  }
  const { auth } = http
  // The provider is the sign-in's own, scheme included: an http:// token URL on the same host would send the code,
  // the PKCE verifier and refresh tokens in cleartext.
  const providerUrls = [auth.authorizeUrl, auth.tokenUrl, auth.revokeUrl].filter((u): u is string => !!u)
  if (!providerUrls.every((u) => originOf(u) === signInOrigin)) {
    return `Its authorize, token and revocation URLs must be on ${signInOrigin}, where Optiply Workflows signs people in.`
  }
  // Who was connected is checked against the person signed in (the ID token's verified email): without `openid` and
  // `email` it can't be, and every quiet connect would be refused.
  const scopes = new Set(auth.scope.split(/[\s,]+/).filter(Boolean))
  if (!scopes.has('openid') || !scopes.has('email')) return 'Its scope must include openid and email.'
  // PKCE on: a code that leaks from the callback can't be traded without the verifier (a public client has no secret).
  if (!auth.pkce) return 'PKCE must be on.'
  // A plain authorize URL: no query (another `audience` would hide there) and no fragment (never sent, so free text).
  // Compared as the browser reads it (case, default port), and shown that way in the review.
  const authorize = new URL(auth.authorizeUrl)
  if (authorize.search !== '' || authorize.hash !== '' || auth.authorizeUrl.includes('#')) {
    return 'Its authorize URL may not have a query (?…) or a fragment (#…).'
  }
  // No other parameter: one Auth0 or a tenant Action reads (`resource`, `organization`, a custom one) could change what
  // is issued. `prompt` may stay: the quiet connect sets its own.
  const params = auth.authorizeParams.filter((p) => p.key)
  if (params.some((p) => !QUIET_PARAMS.has(p.key)))
    return 'Only the audience and prompt parameters may be set.'
  // Nothing the admin's review shows holds a control or line-break character.
  const shown = [
    auth.authorizeUrl,
    auth.clientId,
    auth.scope,
    ...params.flatMap((p) => [p.key, p.value]),
    ...http.allowedHosts,
  ]
  if (shown.some((text) => CONTROL.test(text))) return 'A setting holds a control or line-break character.'
  // A token for Optiply's API only: the audience is that one, said once and exactly as sent (not Auth0's Management
  // API, nor none, which leaves it to the tenant's default). Names are sent as written and Auth0 reads them
  // case-sensitively, so a look-alike (`Audience`) is refused rather than read as the one.
  const audienceLike = auth.authorizeParams.filter((p) => p.key.trim().toLowerCase() === 'audience')
  if (
    audienceLike.length !== 1 ||
    audienceLike[0]!.key !== 'audience' ||
    audienceLike[0]!.value !== OPTIPLY_AUDIENCE
  ) {
    return `Its audience must be exactly ${OPTIPLY_AUDIENCE}, set once.`
  }
  const onlyApi = 'Its base URL must be https://api.optiply.com, and its allowed hosts only api.optiply.com.'
  if (type === 'bigquery') {
    return (config.auth as { type?: unknown } | undefined)?.type === 'optiply'
      ? null
      : 'BigQuery must sign in with an Optiply account.'
  }
  if (type === 'sdk') {
    // Where the runner lets it connect (sdkAllowedHosts: its allowed hosts, else the base URL's host, https on 443
    // only): Optiply's API over https and nothing else; never a private network. The proxy takes a host listed
    // without a port as 443 only, so api.optiply.com and api.optiply.com:443 are the same.
    if (http.allowPrivateNetwork) return 'Private networks must be off.'
    const base = new URL(http.baseUrl)
    const hosts = sdkAllowedHosts({ allowedHosts: http.allowedHosts, baseUrl: http.baseUrl })
    return base.protocol === 'https:' && optiplyHost(base.host) && hosts.every((h) => SDK_TOKEN_HOSTS.has(h))
      ? null
      : 'Its base URL must be https://api.optiply.com, with no allowed hosts listed (or only api.optiply.com).'
  }
  if (type !== 'rest' && type !== 'graphql' && type !== 'openapi') {
    return 'This kind of resource can’t connect accounts automatically.'
  }
  const base = new URL(http.baseUrl)
  return base.protocol === 'https:' && optiplyHost(base.host) && http.allowedHosts.every(optiplyHost)
    ? null
    : onlyApi
}

/** Whether this config signs people in where Optiply Workflows does: its eligibility is worth explaining to admins. */
export function signsInAtOptiply(
  type: string,
  config: Record<string, unknown>,
  signInOrigin: string,
): boolean {
  const http = httpConfigFor(type, config)
  return http?.auth.type === 'oauth2AuthorizationCode' && originOf(http.auth.authorizeUrl) === signInOrigin
}

/** What an admin approves, shown before they do: the client, what it asks for, and where the tokens go. */
export interface QuietConnectSummary {
  provider: string
  /** As saved, query included: what the browser is sent to. */
  authorizeUrl: string
  /** Every extra parameter, as sent (`key=value`). */
  authorizeParams: string[]
  clientId: string
  scope: string
  audience: string | null
  sendsTo: string[]
  /** An SDK: its code snippets get the person's token itself (said in the review before approving). */
  codeGetsToken: boolean
}

export function quietConnectSummary(
  type: string,
  config: Record<string, unknown>,
): QuietConnectSummary | null {
  const http = httpConfigFor(type, config)
  if (http?.auth.type !== 'oauth2AuthorizationCode') return null
  const { auth } = http
  const audience = auth.authorizeParams.find((p) => p.key === 'audience')?.value ?? null
  const base = new URL(http.baseUrl)
  const sendsTo =
    type === 'bigquery'
      ? ['Google STS (the Optiply data platform, fixed)']
      : type === 'sdk'
        ? sdkAllowedHosts({ allowedHosts: http.allowedHosts, baseUrl: http.baseUrl })
        : [base.host, ...http.allowedHosts].filter((h, i, all) => all.indexOf(h) === i)
  return {
    provider: originOf(auth.authorizeUrl) ?? auth.authorizeUrl,
    // As the browser reads it: what it is sent to.
    authorizeUrl: new URL(auth.authorizeUrl).href,
    authorizeParams: auth.authorizeParams.filter((p) => p.key).map((p) => `${p.key}=${p.value}`),
    clientId: auth.clientId,
    scope: auth.scope,
    audience,
    sendsTo,
    codeGetsToken: type === 'sdk',
  }
}

/**
 * What an admin's approval is for: the OAuth settings' consent fingerprint, and for an SDK also its code (setup code,
 * packages, package index, options, language), which gets each person's token: changing it pauses quiet connects
 * until approved again. People's connections stay (only the consent fingerprint decides those).
 */
export function approvalFingerprint(type: string, settings: Record<string, unknown>): string | null {
  const consent = authFingerprint(type, settings)
  if (consent === null || type !== 'sdk') return consent
  const { setup, packages, pythonIndex, options, language } = settings as Record<string, unknown>
  const code = createHash('sha256')
    .update(
      JSON.stringify([language ?? null, packages ?? [], pythonIndex ?? null, options ?? {}, setup ?? '']),
    )
    .digest('base64url')
  return `${consent}.${code}`
}

/** Whether an admin approved quiet connects for this config's current OAuth settings (their fingerprint). */
export function quietConnectApproved(
  type: string,
  row: Pick<ResourceConfig, 'config' | 'overrides' | 'autoConnectHash'>,
) {
  return (
    row.autoConnectHash !== null && row.autoConnectHash === approvalFingerprint(type, effectiveConfig(row))
  )
}

/**
 * Whether this config may be connected quietly now: its tokens only reach Optiply (`onlyOptiply`) and an admin approved
 * its current settings. Checked when listing, when starting and before storing, on the config actually used.
 */
export function quietConnectAllowed(
  type: string,
  row: Pick<ResourceConfig, 'config' | 'overrides' | 'autoConnectHash'>,
  signInOrigin: string,
): boolean {
  return onlyOptiply(type, effectiveConfig(row), signInOrigin) && quietConnectApproved(type, row)
}

/**
 * The accounts to connect for this person after signing in through `signInIssuer`: per-person OAuth sign-in on the
 * same provider (its session is the one the sign-in just made), on resources they may use in environments they may
 * use, whose tokens only reach Optiply and whose settings an admin approved (`quietConnectAllowed`), not disconnected
 * by the person (an opt-out) or held back, and not connected yet (or under other settings, or needing a reconnect).
 */
export async function autoConnectTargets(
  db: Db,
  keyring: Keyring,
  user: { id: string; isAdmin: boolean },
  signInIssuer: string,
): Promise<AutoConnectTarget[]> {
  const signInOrigin = originOf(signInIssuer)
  if (!signInOrigin) return []
  const access = await loadAccess(db, user)
  const rows = await db
    .select({ resource: resources, config: resourceConfigs })
    .from(resourceConfigs)
    .innerJoin(resources, eq(resources.id, resourceConfigs.resourceId))
  // One odd row is skipped, never the whole list.
  const candidates = rows.filter(({ resource, config }) => {
    try {
      if (!access.level(resource, config.environmentId)) return false
      return quietConnectAllowed(resource.type, config, signInOrigin)
    } catch {
      return false
    }
  })
  if (!candidates.length) return []

  const [mine, optouts] = await Promise.all([
    db.select().from(oauthTokens).where(eq(oauthTokens.userId, user.id)),
    db
      .select({
        resourceConfigId: oauthAutoConnectOptouts.resourceConfigId,
        retryAfter: oauthAutoConnectOptouts.retryAfter,
      })
      .from(oauthAutoConnectOptouts)
      .where(eq(oauthAutoConnectOptouts.userId, user.id)),
  ])
  const byConfig = new Map(mine.map((row) => [row.resourceConfigId, row]))
  const now = Date.now()
  // Accounts the person disconnected stay so until they connect them again by hand; a failed quiet connect waits.
  const declined = new Set(
    optouts.filter((o) => !o.retryAfter || o.retryAfter.getTime() > now).map((o) => o.resourceConfigId),
  )
  return candidates
    .filter(({ resource, config }) => {
      if (declined.has(config.id)) return false
      const row = byConfig.get(config.id)
      if (row?.status !== 'active') return true
      const settings = effectiveConfig(config)
      if (row.consentHash !== authFingerprint(resource.type, settings)) return true
      // Connected, but run out with no way to renew: connect again. Tokens that won't decrypt: left alone.
      try {
        return !renewable(keyring, resource.type, settings, row) && row.expiresAt!.getTime() <= now
      } catch {
        return false
      }
    })
    .sort((a, b) => a.resource.slug.localeCompare(b.resource.slug) || a.config.id.localeCompare(b.config.id))
    .map(({ resource, config }) => ({
      resourceId: resource.id,
      environmentId: config.environmentId,
      configId: config.id,
    }))
}

/**
 * Holds back a quiet connect that failed (a screen needed, another account, an error), so signing in doesn't try it
 * again for a day, nor spend the sign-in's redirects on it. A disconnect (no retry time) stays as it is.
 */
export async function deferQuietConnect(db: Db, userId: string, resourceConfigId: string): Promise<void> {
  const retryAfter = new Date(Date.now() + AUTO_CONNECT_RETRY_MS)
  await db
    .insert(oauthAutoConnectOptouts)
    .values({ userId, resourceConfigId, retryAfter })
    .onConflictDoUpdate({
      target: [oauthAutoConnectOptouts.userId, oauthAutoConnectOptouts.resourceConfigId],
      set: { retryAfter },
      setWhere: isNotNull(oauthAutoConnectOptouts.retryAfter),
    })
}

/** A quiet connect that worked: its hold-back (written before the browser went to the provider) goes. */
export async function clearQuietHoldBack(db: Db, userId: string, resourceConfigId: string): Promise<void> {
  await db
    .delete(oauthAutoConnectOptouts)
    .where(
      and(
        eq(oauthAutoConnectOptouts.userId, userId),
        eq(oauthAutoConnectOptouts.resourceConfigId, resourceConfigId),
        isNotNull(oauthAutoConnectOptouts.retryAfter),
      ),
    )
}
