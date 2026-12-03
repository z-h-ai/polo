/**
 * POO-259 U1 stub admin: mirrors the production polo-admin payment contract
 * exactly (see plan「upstream 已核实」), on two loopback ports:
 *
 *   admin port (http://127.0.0.1:<adminPort>)
 *     GET  /pay/handoff                              one-time handoff page
 *     POST /api/auth/payment-handoff/redeem          same-origin JSON POST,
 *                                                    returns
 *                                                    {status:'claimed',redirectPath}
 *                                                    + Set-Cookie
 *                                                    organization_session=…;
 *                                                    Path=/; HttpOnly;
 *                                                    SameSite=Strict (NOT a 302)
 *     GET  /pay/<psid>/credits/consumption           normal page (title
 *                                                    「积分与用量」, SVG icon
 *                                                    link, pay-home marker) or
 *                                                    server-rendered login card
 *                                                    (meta polo-session-state=
 *                                                    expired + payment-session-
 *                                                    entry test id)
 *     GET  /icon.svg                                 monochrome site icon
 *     POST /api/auth/logout                          Bearer revocation
 *     POST /__control/*                              harness-only controls
 *                                                    (issue-ticket, expire-all,
 *                                                    mode, state)
 *   outside port (http://127.0.0.1:<outsidePort>)
 *     GET  /outside                                  records hits (for the
 *                                                    cross-origin/external-
 *                                                    open spikes)
 *
 * Logging: request paths never carry fragments (the browser strips them), and
 * ticket/cookie VALUES are never written to logs — only presence/validity and
 * a sha256 prefix of the ticket.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'

export interface StubRequestLogEntry {
  ts: number
  method: string
  path: string
  origin: string | null
  cookieNames: string[]
  cookieValid: boolean | null
  status: number
  note?: string
}

export interface StubOutsideHit {
  ts: number
  via: string
  userAgent: string
}

export interface StubAdmin {
  adminOrigin: string
  outsideOrigin: string
  /** Resolves when both loopback servers are listening; rejects on bind errors. */
  ready: Promise<void>
  issueTicket: (psid: string) => { handoffUrl: string; ticketId: string; ticketSha256Prefix: string }
  expireAllSessions: () => void
  setMode: (mode: 'ok' | 'expired') => void
  getState: () => {
    mode: 'ok' | 'expired'
    ticketsIssued: number
    liveSessions: number
    requests: StubRequestLogEntry[]
    outsideHits: StubOutsideHit[]
  }
  close: () => Promise<void>
}

const TICKET_PREFIX_LOGGED = 10
const REQUEST_LOG_CAP = 800
const OUTSIDE_LOG_CAP = 100

function maskTicketForLog(ticket: string): string {
  return `sha256:${createHash('sha256').update(ticket).digest('hex').slice(0, TICKET_PREFIX_LOGGED)}(len=${ticket.length})`
}

export function createStubAdmin(options: { adminPort: number; outsidePort: number }): StubAdmin {
  const { adminPort, outsidePort } = options
  const adminOrigin = `http://127.0.0.1:${adminPort}`
  const outsideOrigin = `http://127.0.0.1:${outsidePort}`
  const psid = 'ps-fixture-1'
  const consumptionPath = `/pay/${psid}/credits/consumption`

  const mode: { value: 'ok' | 'expired' } = { value: 'ok' }
  /** ticket → { psid, redeemed } (single redeem per production contract) */
  const tickets = new Map<string, { psid: string; redeemed: boolean; issuedAt: number }>()
  /** cookie token → session */
  const sessions = new Map<string, { psid: string; revoked: boolean }>()
  const requests: StubRequestLogEntry[] = []
  const outsideHits: StubOutsideHit[] = []
  let ticketsIssued = 0

  const parseCookies = (req: IncomingMessage): Record<string, string> => {
    const header = req.headers.cookie
    if (!header) return {}
    const out: Record<string, string> = {}
    for (const part of header.split(';')) {
      const idx = part.indexOf('=')
      if (idx < 0) continue
      out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim()
    }
    return out
  }

  const readSessionToken = (req: IncomingMessage): string | null =>
    parseCookies(req)['organization_session'] ?? null

  const sessionValid = (token: string | null): boolean =>
    typeof token === 'string' && sessions.get(token)?.revoked === false

  const logRequest = (
    req: IncomingMessage,
    path: string,
    status: number,
    cookieValid: boolean | null,
    note?: string,
  ) => {
    const names = Object.keys(parseCookies(req))
    requests.push({
      ts: Date.now(),
      method: req.method ?? '?',
      path,
      origin: req.headers.origin ?? null,
      cookieNames: names,
      cookieValid,
      status,
      note,
    })
    if (requests.length > REQUEST_LOG_CAP) requests.splice(0, requests.length - REQUEST_LOG_CAP)
  }

  const sendJson = (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    })
    res.end(payload)
  }

  const sendHtml = (res: ServerResponse, html: string, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(html)
  }

  /* ── pages ──────────────────────────────────────────────────────────── */

  const iconSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#0F172A" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M18.09 10.37V6.63"/><path d="M6.03 2H6a2.82 2.82 0 0 0 0 5.65h4.05a2.81 2.81 0 1 1 0 5.63H10a2.82 2.82 0 1 0 0 5.65h4a2.82 2.82 0 0 0 2.82-2.82"/></svg>'

  const handoffPage = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>积分与用量</title>
<link rel="icon" type="image/svg+xml" href="/icon.svg?v=handoff">
</head>
<body>
<div id="msg">正在打开支付中心…</div>
<pre id="err" hidden style="color:#b00"></pre>
<script>
(function () {
  var m = location.hash.match(/ticket=([A-Za-z0-9._-]+)/)
  var ticket = m ? m[1] : ''
  window.__handoff = { ticketPresent: Boolean(ticket), ticketSha256Prefix: null, fragmentDropped: false, stage: 'init' }
  history.replaceState(null, '', location.pathname + location.search)
  window.__handoff.fragmentDropped = location.hash === ''
  fetch('/api/auth/payment-handoff/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ ticket: ticket })
  }).then(function (r) { return r.json() }).then(function (d) {
    window.__handoff.stage = 'redeem-answered'
    if (d && d.status === 'claimed' && typeof d.redirectPath === 'string') {
      window.__handoff.redirectPath = d.redirectPath
      window.location.assign(d.redirectPath)
    } else {
      window.__handoff.stage = 'error'
      document.getElementById('msg').hidden = true
      var err = document.getElementById('err')
      err.hidden = false
      err.textContent = 'handoff failed: ' + JSON.stringify(d)
    }
  }).catch(function (e) {
    window.__handoff.stage = 'error'
    document.getElementById('msg').hidden = true
    var err = document.getElementById('err')
    err.hidden = false
    err.textContent = String(e)
  })
})()
</script>
</body>
</html>`

  const consumptionPage = () => `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>积分与用量</title>
<link rel="icon" type="image/svg+xml" href="/icon.svg?v=payhome">
</head>
<body data-page="consumption">
<h1>积分与用量</h1>
<div data-testid="pay-home">consumption-ok</div>
<div id="controls">
  <a id="ctl-same-origin" href="${consumptionPath}?again=1">同源导航</a>
  <a id="ctl-cross-origin" href="${outsideOrigin}/outside?via=plain-cross-origin-link">跨源链接</a>
  <a id="ctl-blank" target="_blank" href="${outsideOrigin}/outside?via=target-blank">新开标签</a>
  <button id="ctl-window-open" type="button">window.open 外部</button>
  <button id="ctl-window-open-file" type="button">window.open file</button>
  <a id="ctl-file" href="file:///etc/hosts">file 链接</a>
</div>
<script>
window.__payLoadedAt = Date.now()
// Boolean returns only: executeJavaScript cannot structured-clone a Window
// proxy, so the host observes the popup attempt as a boolean.
window.__payOpenExternal = function () { return window.open('${outsideOrigin}/outside?via=window-open', '_blank') === null }
window.__payOpenExternalFile = function () { return window.open('file:///etc/hosts', '_blank') === null }
window.__payClickBlank = function () { document.getElementById('ctl-blank').click() }
window.__payClickCrossOrigin = function () { document.getElementById('ctl-cross-origin').click() }
window.__payClickFile = function () { document.getElementById('ctl-file').click() }
document.getElementById('ctl-window-open').addEventListener('click', function () { window.__payOpenExternal() })
document.getElementById('ctl-window-open-file').addEventListener('click', function () { window.__payOpenExternalFile() })
</script>
</body>
</html>`

  const loginCardPage = () => `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>积分与用量</title>
<link rel="icon" type="image/svg+xml" href="/icon.svg?v=login">
<meta name="polo-session-state" content="expired">
</head>
<body data-page="login-card">
<div data-testid="payment-session-entry">登录后查看积分与用量</div>
</body>
</html>`

  const outsidePage = (via: string) => `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>外部页</title></head>
<body data-page="outside">
<div data-testid="outside-page">outside hit (via=${via})</div>
</body>
</html>`

  /* ── admin server ───────────────────────────────────────────────────── */

  const adminServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', adminOrigin)
    const path = url.pathname
    const search = url.search
    void handle(req, res, path, search).catch(error => {
      sendJson(res, 500, { error: String(error) })
    })
  })

  async function handle(req: IncomingMessage, res: ServerResponse, path: string, search: string) {
    // Harness-only controls (never linked from guest pages).
    if (path === '/__control/issue-ticket' && req.method === 'POST') {
      const ticketId = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')
      tickets.set(ticketId, { psid, redeemed: false, issuedAt: Date.now() })
      ticketsIssued += 1
      const handoffUrl = `${adminOrigin}/pay/handoff#ticket=${ticketId}`
      sendJson(res, 200, { handoffUrl, ticketSha256Prefix: maskTicketForLog(ticketId), consumptionPath })
      return
    }
    if (path === '/__control/expire-all' && req.method === 'POST') {
      let n = 0
      for (const session of sessions.values()) {
        if (!session.revoked) { session.revoked = true; n += 1 }
      }
      sendJson(res, 200, { revoked: n })
      return
    }
    if (path === '/__control/mode' && req.method === 'POST') {
      const body = await readJson(req)
      const requested = body?.mode
      if (requested === 'ok' || requested === 'expired') mode.value = requested
      sendJson(res, 200, { mode: mode.value })
      return
    }
    if (path === '/__control/state' && req.method === 'GET') {
      sendJson(res, 200, {
        mode: mode.value,
        ticketsIssued,
        liveSessions: [...sessions.values()].filter(s => !s.revoked).length,
        requests: requests.slice(-120),
        outsideHits: outsideHits.slice(-50),
      })
      return
    }

    if (path === '/pay/handoff' && req.method === 'GET') {
      logRequest(req, path, 200, null, 'handoff page (fragment never sent by the browser)')
      sendHtml(res, handoffPage)
      return
    }

    if (path === '/api/auth/payment-handoff/redeem' && req.method === 'POST') {
      // Same-origin Origin check (production redeem/route.ts contract).
      const origin = req.headers.origin ?? null
      if (origin !== adminOrigin) {
        await drain(req)
        logRequest(req, path, 403, null, `origin mismatch: ${origin ?? '(none)'}`)
        sendJson(res, 403, { status: 'error', code: 'origin_mismatch' })
        return
      }
      const body = await readJson(req)
      const ticket = typeof body?.ticket === 'string' ? body.ticket : ''
      const record = tickets.get(ticket)
      if (!record) {
        logRequest(req, path, 401, null, `unknown ticket ${maskTicketForLog(ticket)}`)
        sendJson(res, 401, { status: 'error', code: 'ticket_invalid' })
        return
      }
      if (record.redeemed) {
        logRequest(req, path, 401, null, `already redeemed ${maskTicketForLog(ticket)}`)
        sendJson(res, 401, { status: 'error', code: 'ticket_redeemed' })
        return
      }
      if (mode.value === 'expired') {
        logRequest(req, path, 401, null, `mode expired, ticket ${maskTicketForLog(ticket)} refused`)
        sendJson(res, 401, { status: 'error', code: 'session_expired' })
        return
      }
      record.redeemed = true
      const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')
      sessions.set(token, { psid: record.psid, revoked: false })
      logRequest(req, path, 200, null, `claimed ticket ${maskTicketForLog(ticket)}; session cookie issued`)
      sendJson(res, 200, { status: 'claimed', redirectPath: consumptionPath }, {
        'Set-Cookie': `organization_session=${token}; Path=/; HttpOnly; SameSite=Strict`,
      })
      return
    }

    const consumptionMatch = /^\/pay\/([A-Za-z0-9._-]+)\/credits\/consumption$/.exec(path)
    if (consumptionMatch && req.method === 'GET') {
      const token = readSessionToken(req)
      const valid = sessionValid(token)
      logRequest(req, path + search, 200, valid, valid ? 'valid session' : 'no valid session → login card')
      sendHtml(res, valid ? consumptionPage() : loginCardPage())
      return
    }

    if (path === '/icon.svg' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' })
      res.end(iconSvg)
      return
    }

    if (path === '/api/auth/logout' && req.method === 'POST') {
      await drain(req)
      const auth = req.headers.authorization ?? ''
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : null
      const revoked = bearer !== null && sessions.get(bearer) !== undefined
      if (revoked) sessions.get(bearer!)!.revoked = true
      logRequest(req, path, 200, bearer !== null ? revoked : null, revoked ? 'bearer session revoked' : 'bearer unknown/absent → ok')
      sendJson(res, 200, { ok: true })
      return
    }

    logRequest(req, path, 404, null, 'no route')
    sendJson(res, 404, { status: 'error', code: 'not_found' })
  }

  /* ── outside server ─────────────────────────────────────────────────── */

  const outsideServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', outsideOrigin)
    if (url.pathname === '/outside' && (req.method === 'GET' || req.method === 'POST')) {
      const via = url.searchParams.get('via') ?? ''
      outsideHits.push({ ts: Date.now(), via, userAgent: req.headers['user-agent'] ?? '' })
      if (outsideHits.length > OUTSIDE_LOG_CAP) outsideHits.splice(0, outsideHits.length - OUTSIDE_LOG_CAP)
      sendHtml(res, outsidePage(via))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'error', code: 'not_found' }))
  })

  /* ── lifecycle ──────────────────────────────────────────────────────── */

  const ready = new Promise<void>((resolve, reject) => {
    let pending = 2
    const onBound = () => { pending -= 1; if (pending === 0) resolve() }
    adminServer.once('error', reject)
    outsideServer.once('error', reject)
    adminServer.listen(adminPort, '127.0.0.1', onBound)
    outsideServer.listen(outsidePort, '127.0.0.1', onBound)
  })

  return {
    adminOrigin,
    outsideOrigin,
    ready,
    issueTicket: () => {
      // Uses the control endpoint shape directly (server is in-process).
      const ticketId = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')
      tickets.set(ticketId, { psid, redeemed: false, issuedAt: Date.now() })
      ticketsIssued += 1
      return {
        handoffUrl: `${adminOrigin}/pay/handoff#ticket=${ticketId}`,
        ticketId,
        ticketSha256Prefix: maskTicketForLog(ticketId),
      }
    },
    expireAllSessions: () => {
      for (const session of sessions.values()) session.revoked = true
    },
    setMode: next => { mode.value = next },
    getState: () => ({
      mode: mode.value,
      ticketsIssued,
      liveSessions: [...sessions.values()].filter(s => !s.revoked).length,
      requests: requests.slice(-120),
      outsideHits: outsideHits.slice(-50),
    }),
    close: async () => {
      await Promise.all([
        new Promise<void>(resolve => adminServer.close(() => resolve())),
        new Promise<void>(resolve => outsideServer.close(() => resolve())),
      ])
    },
  }
}

function drain(req: IncomingMessage): Promise<void> {
  return new Promise(resolve => { req.on('data', () => {}); req.on('end', resolve) })
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise(resolve => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      try { resolve(JSON.parse(raw) as Record<string, unknown>) } catch { resolve(null) }
    })
  })
}
