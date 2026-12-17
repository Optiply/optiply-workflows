/** `ftp` in code blocks: the sandbox bridge to the host's CodeFtp, its errors, and closing with the block. */
import type { CodeFtp, CodeFtpSessions } from '@ow/connectors'
import { ConnectorError } from '@ow/connectors'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { code, run, testServices, wf } from './helpers'

const t = testServices()
beforeEach(() => t.reset())
afterAll(() => t.close())

/** A CodeFtp stand-in: records calls, answers like the real one, and counts what's closed. */
function fakeFtp(opts: { slowDownload?: boolean } = {}) {
  const state = {
    calls: [] as [string, unknown[]][],
    closedAll: 0,
    aborted: 0,
    /** Aborts that came while a download was still running (a timeout), not after the code returned. */
    abortedMidDownload: 0,
  }
  let downloading = false
  const ftp: Pick<CodeFtp, 'sessions'> = {
    sessions(signal) {
      signal.addEventListener(
        'abort',
        () => {
          state.aborted++
          if (downloading) state.abortedMidDownload++
        },
        { once: true },
      )
      return {
        async call(method: string, args: unknown[]) {
          state.calls.push([method, args])
          if (method === 'connect') {
            const o = args[0] as { password?: string }
            if (o.password !== 'right')
              throw new ConnectorError('connection', "Can't connect to h: 530 Login incorrect.")
            return { id: '1', protocol: 'ftp', hostFingerprint: null }
          }
          if (method === 'download') {
            downloading = true
            try {
              if (opts.slowDownload) await new Promise((r) => setTimeout(r, 10_000))
            } finally {
              downloading = false
            }
            return '<stock/>'
          }
          return null
        },
        closeAll() {
          state.closedAll++
        },
      } as unknown as CodeFtpSessions
    },
  }
  return { ftp, state }
}

const ftpWorkflow = (src: string, settings?: object) =>
  wf([code('get', src, settings)], [['startTrigger', 'get']])

describe('ftp in code blocks', () => {
  it('downloads through the host, and closes the connections when the code finishes', async () => {
    const { ftp, state } = fakeFtp()
    const { outcome, data } = await run(
      { ...t.services, ftp },
      ftpWorkflow(
        'const c = await ftp.connect({ host: "h", user: "u", password: "right" })\nreturn await c.download("/out/stock.xml")',
      ),
    )
    expect(outcome.status).toBe('succeeded')
    expect(data('get')).toBe('<stock/>')
    expect(state.calls.map(([m]) => m)).toEqual(['connect', 'download'])
    expect(state.closedAll).toBe(1)
    expect(state.abortedMidDownload).toBe(0)
  })

  it('reports a failure as an error that code can catch', async () => {
    const { ftp } = fakeFtp()
    const { outcome, data } = await run(
      { ...t.services, ftp },
      ftpWorkflow(
        'try { await ftp.connect({ host: "h", password: "wrong" }) } catch (e) { return e.message }',
      ),
    )
    expect(outcome.status).toBe('succeeded')
    expect(data('get')).toBe("ftp.connect failed: Can't connect to h: 530 Login incorrect.")
  })

  it("fails without the service, saying ftp isn't available", async () => {
    const { outcome } = await run(t.services, ftpWorkflow('return await ftp.connect({ host: "h" })'))
    expect(outcome.error).toMatchObject({
      block: 'get',
      message: expect.stringContaining("ftp isn't available here"),
    })
  })

  it('closes the connections when the block times out', async () => {
    const { ftp, state } = fakeFtp({ slowDownload: true })
    const { outcome } = await run(
      { ...t.services, ftp },
      ftpWorkflow(
        'const c = await ftp.connect({ host: "h", password: "right" })\nreturn await c.download("/x")',
        {
          timeoutMs: 300,
        },
      ),
    )
    expect(outcome.error).toMatchObject({ code: 'timeout', block: 'get' })
    // The signal fired while the download was still running: the timeout, not the code's normal end. The real
    // CodeFtpSessions closes everything on it (connectors' code-ftp tests).
    await expect.poll(() => state.abortedMidDownload).toBe(1)
  })
})
