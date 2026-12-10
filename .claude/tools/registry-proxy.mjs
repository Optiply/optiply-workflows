#!/usr/bin/env node

// The only way out of the review sandbox's `--fetch` (see review-sandbox.mjs): an HTTPS proxy that tunnels to the npm
// registry, registry.npmjs.org:443, and refuses everything else (another host or port, plain HTTP). The fetch's
// sandbox may reach only this proxy on localhost, with no DNS, so whatever a lockfile names (a tarball URL, a git
// repo, another registry), pnpm can download only from the registry. TLS runs end to end through the tunnel: pnpm
// checks the registry's certificate, and the store checks each package's integrity.
//
// review-sandbox.mjs starts it as the user, outside the sandbox, for one fetch: it prints its port on the first line
// and stops when its stdin closes (its parent exits or kills it).
//
// Test: node --test .claude/hooks/review-sandbox.test.mjs

import { realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { fileURLToPath } from 'node:url'

export const REGISTRY = 'registry.npmjs.org:443'

/**
 * Starts the proxy on 127.0.0.1 (a free port) and resolves to the server. `allow` is the one CONNECT target it
 * tunnels; `upstream` where to (the tests point it at a local server).
 */
export function startProxy({ allow = REGISTRY, upstream = { host: 'registry.npmjs.org', port: 443 } } = {}) {
  const server = createServer((_req, res) => {
    // Plain HTTP (a proxied GET): refused.
    res.writeHead(403, { connection: 'close' })
    res.end()
  })
  server.on('connect', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    // The target exactly as pnpm sends it for the registry: no other spelling, host or port.
    if (req.url !== allow) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    const up = connect(upstream.port, upstream.host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) up.write(head)
      up.pipe(socket)
      socket.pipe(up)
    })
    up.setTimeout(120_000, () => up.destroy())
    // Either side closing (an error, the idle timeout, the client leaving) closes the other.
    up.on('error', () => socket.destroy())
    up.on('close', () => socket.destroy())
    socket.on('close', () => up.destroy())
  })
  server.on('clientError', (_error, socket) => socket.destroy())
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const server = await startProxy()
  process.stdout.write(`${server.address().port}\n`)
  process.stdin.on('end', () => process.exit(0))
  process.stdin.on('close', () => process.exit(0))
  process.stdin.resume()
}
