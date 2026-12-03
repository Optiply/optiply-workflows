import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns'
import { BlockList, isIP } from 'node:net'

/**
 * Addresses a user-supplied URL must not reach unless the resource opts in: loopback, private and shared address
 * space, link-local (incl. cloud metadata at 169.254.169.254), multicast and reserved ranges. Node's BlockList
 * also matches IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`) against the IPv4 rules.
 */
const blocked = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4')
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6')
}

export class BlockedAddressError extends Error {
  override name = 'BlockedAddressError'
  readonly code = 'OW_BLOCKED_ADDRESS'
}

export function isPrivateAddress(address: string): boolean {
  const host = address.replace(/^\[|\]$/g, '')
  const family = isIP(host)
  if (family === 0) return false
  return blocked.check(host, family === 4 ? 'ipv4' : 'ipv6')
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void

/**
 * A `dns.lookup` replacement for socket connections that refuses private addresses. Checking at connect time,
 * on the addresses actually used, means a hostname that resolves (or later re-resolves) to an internal IP is
 * still blocked.
 */
export function guardedLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  dnsLookup(hostname, options, (err, address, family) => {
    if (err) return callback(err, '')
    const list: LookupAddress[] = Array.isArray(address) ? address : [{ address, family: family ?? 4 }]
    const bad = list.find((a) => isPrivateAddress(a.address))
    if (bad) {
      return callback(
        new BlockedAddressError(
          `${hostname} resolves to a private address (${bad.address})`,
        ) as NodeJS.ErrnoException,
        '',
      )
    }
    callback(null, address, family)
  })
}

/**
 * `guardedLookup`, except that hostnames matching `hosts` (patterns as `hostMatches`) may resolve to private addresses:
 * hosts an admin allowed by name (the built-in REST API resource's `REST_API_PRIVATE_HOSTS`, M27).
 */
export function guardedLookupExcept(hosts: readonly string[]) {
  return (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    if (hosts.some((p) => hostMatches(hostname, p))) dnsLookup(hostname, options, callback)
    else guardedLookup(hostname, options, callback)
  }
}

/** `api.example.com` matches itself; `*.example.com` matches any subdomain (not the apex). */
export function hostMatches(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase()
  const p = pattern.trim().toLowerCase()
  if (p.startsWith('*.')) return host.endsWith(p.slice(1))
  return host === p
}

/** How `privateHttpTarget` resolves a name: every address it has. Tests pass their own. */
export type LookupAll = (hostname: string) => Promise<{ address: string }[]>

const lookupAll: LookupAll = (hostname) =>
  new Promise((resolve, reject) =>
    dnsLookup(hostname, { all: true }, (err, addresses) => (err ? reject(err) : resolve(addresses))),
  )

/**
 * An address credentials may reach over plain http: a private one (loopback, private ranges, link-local, ULA), but
 * not NAT64's 64:ff9b::/96, which reaches the public internet on networks that have it.
 */
function privateForCredentials(address: string): boolean {
  const host = address.replace(/^\[|\]$/g, '').toLowerCase()
  if (/^64:ff9b:/.test(host)) return false
  return isPrivateAddress(host)
}

/**
 * The reverse of `guardedLookup`, for http requests carrying credentials that `privateHttpTarget` let through: the
 * connection may only go to private addresses (by `privateForCredentials`), whatever the name resolves to by then. The
 * check and the connection each look the name up, so a DNS answer that changes in between (private, then public)
 * is refused here instead of reaching a public address in cleartext.
 */
export function privateOnlyLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  dnsLookup(hostname, options, (err, address, family) => {
    if (err) return callback(err, '')
    const list: LookupAddress[] = Array.isArray(address) ? address : [{ address, family: family ?? 4 }]
    const bad = list.find((a) => !privateForCredentials(a.address))
    if (bad) {
      return callback(
        new BlockedAddressError(
          `${hostname} now resolves to a public address (${bad.address}): a connected account's credentials only go there over https`,
        ) as NodeJS.ErrnoException,
        '',
      )
    }
    callback(null, address, family)
  })
}

/**
 * Whether a host is on a private network, by where it actually is: an IP literal as it is, a name by every address it
 * resolves to (one public, and it isn't; one that doesn't resolve throws `HostLookupError`). What sending credentials over plain http needs on a resource
 * allowed to reach private networks: a name alone (`internal-api`, `ai`) says nothing about where it goes.
 */
export async function privateHttpTarget(
  hostname: string,
  opts: { lookup?: LookupAll; signal?: AbortSignal } = {},
): Promise<boolean> {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (isIP(host)) return privateForCredentials(host)
  // Looked up for each request, not cached: a cached "private" would outlive a DNS change to a public address
  // (only http requests with a connected account's token on private-network resources pay for it).
  try {
    // A request already cancelled starts no lookup (one left running would reject with nothing to handle it).
    opts.signal?.throwIfAborted()
    const addresses = await abortable((opts.lookup ?? lookupAll)(host), opts.signal)
    return addresses.length > 0 && addresses.every((a) => privateForCredentials(a.address))
  } catch (err) {
    // The query's own timeout or cancel ends the wait, as it would the request's.
    if (opts.signal?.aborted) throw opts.signal.reason
    // A name that doesn't resolve (a stopped container, a typo) is that, not an https problem: the caller says so.
    throw new HostLookupError(host, err)
  }
}

/** The name behind an http URL couldn't be looked up; `cause` is the resolver's error (`ENOTFOUND`…). */
export class HostLookupError extends Error {
  override name = 'HostLookupError'
  constructor(
    readonly host: string,
    override readonly cause: unknown,
  ) {
    super(`Could not look up ${host}`)
  }
}

/** `promise`, unless `signal` aborts first (with its reason). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  // Handled whatever happens: if the signal wins, the lookup may still reject later, and an unhandled rejection ends
  // the process.
  promise.catch(() => {})
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}
