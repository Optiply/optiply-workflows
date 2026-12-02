import { httpConfigFor, sdkAllowedHosts } from '@ow/connectors'
import type { Keyring } from '@ow/crypto'
import { type Db, oauthTokens, resourceConfigs, resources } from '@ow/db'
import { eq } from 'drizzle-orm'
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

/** Optiply's own hosts: where a quietly connected token may be sent. */
function optiplyHost(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/^\*\./, '').replace(/:\d+$/, '')
  return name === 'optiply.com' || name.endsWith('.optiply.com')
}

const hostOf = (url: string | undefined) => {
  try {
    return url ? new URL(url).host.toLowerCase() : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether the tokens of this config can only reach Optiply: the sign-in's own provider (authorize, token and
 * revocation URLs on its host) and Optiply's API hosts. A quiet connect skips the click a person would otherwise make,
 * so a resource pointed elsewhere (a base URL, an allowed host, an SDK's hosts) is never connected on its own.
 * BigQuery's Optiply sign-in sends the token only to Google STS, fixed in code.
 */
export function onlyOptiply(type: string, config: Record<string, unknown>, signInHost: string): boolean {
  const http = httpConfigFor(type, config)
  if (http?.auth.type !== 'oauth2AuthorizationCode' || http.auth.tokens !== 'perUser') return false
  const { auth } = http
  const providerHosts = [auth.authorizeUrl, auth.tokenUrl, auth.revokeUrl].filter((u): u is string => !!u)
  if (!providerHosts.every((u) => hostOf(u) === signInHost)) return false
  if (type === 'bigquery') return (config.auth as { type?: unknown } | undefined)?.type === 'optiply'
  if (type === 'sdk') {
    const sdk = config as { allowedHosts?: string[]; baseUrl?: string }
    const hosts = sdkAllowedHosts({ allowedHosts: sdk.allowedHosts ?? [], baseUrl: sdk.baseUrl })
    const base = hostOf(sdk.baseUrl)
    return hosts.length > 0 && hosts.every(optiplyHost) && (!base || optiplyHost(base))
  }
  if (type !== 'rest' && type !== 'graphql' && type !== 'openapi') return false
  const base = new URL(http.baseUrl)
  return base.protocol === 'https:' && optiplyHost(base.host) && http.allowedHosts.every(optiplyHost)
}

/**
 * The accounts to connect for this person after signing in through `signInIssuer`: per-person OAuth sign-in on the
 * same provider host (its session is the one the sign-in just made), on resources they may use in environments they
 * may use, whose tokens only reach Optiply (`onlyOptiply`), and not connected yet (or connected under other settings,
 * or needing a reconnect).
 */
export async function autoConnectTargets(
  db: Db,
  keyring: Keyring,
  user: { id: string; isAdmin: boolean },
  signInIssuer: string,
): Promise<AutoConnectTarget[]> {
  const signInHost = hostOf(signInIssuer)
  if (!signInHost) return []
  const access = await loadAccess(db, user)
  const rows = await db
    .select({ resource: resources, config: resourceConfigs })
    .from(resourceConfigs)
    .innerJoin(resources, eq(resources.id, resourceConfigs.resourceId))
  const candidates = rows.filter(({ resource, config }) => {
    if (!access.level(resource, config.environmentId)) return false
    return onlyOptiply(resource.type, effectiveConfig(config), signInHost)
  })
  if (!candidates.length) return []

  const mine = await db.select().from(oauthTokens).where(eq(oauthTokens.userId, user.id))
  const byConfig = new Map(mine.map((row) => [row.resourceConfigId, row]))
  const now = Date.now()
  return candidates
    .filter(({ resource, config }) => {
      const row = byConfig.get(config.id)
      if (row?.status !== 'active') return true
      const settings = effectiveConfig(config)
      if (row.consentHash !== authFingerprint(resource.type, settings)) return true
      // Connected, but run out with no way to renew: connect again.
      return !renewable(keyring, resource.type, settings, row) && row.expiresAt!.getTime() <= now
    })
    .sort((a, b) => a.resource.slug.localeCompare(b.resource.slug) || a.config.id.localeCompare(b.config.id))
    .map(({ resource, config }) => ({
      resourceId: resource.id,
      environmentId: config.environmentId,
      configId: config.id,
    }))
}
