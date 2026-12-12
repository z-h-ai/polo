/**
 * POO-259 U7 stub admin: mirrors the production polo-admin payment contract
 * (see plan「upstream 已核实」+ the upstream redeem route), on two loopback ports:
 *
 * POO-281 ASSUMPTION: the redeem `redirectPath` served here (`/pay/<psid>`,
 * the payment center home = compute-goods page) presupposes polo-admin
 * POL-313 moving the SERVER-side handoff landing path to the compute-goods
 * home. Until POL-313 lands, this stub mirrors the TARGET contract — the
 * client side only validates the `/pay/` prefix either way.
 *
 *   admin port (http://127.0.0.1:<adminPort>)
 *     GET  /pay/handoff                              one-time handoff page
 *     POST /api/auth/payment-handoff/redeem          same-origin JSON POST,
 *                                                    returns
 *                                                    {status:'claimed',redirectPath}
 *                                                    + Set-Cookie
 *                                                    organization_session=…;
 *                                                    Path=/; Max-Age=<30d>;
 *                                                    HttpOnly; SameSite=Strict
 *                                                    (NOT a 302; Max-Age per the
 *                                                    upstream serializeSessionCookie
 *                                                    — the session cookie is
 *                                                    PERSISTENT, which is what
 *                                                    makes S06's direct-entry
 *                                                    restore possible)
 *     GET  /pay/<psid>                               payment center home =
 *                                                    compute-goods page (pay
 *                                                    shell: title「积分与用量」,
 *                                                    SVG icon link, sidebar+
 *                                                    topbar shell, 「STUB」
 *                                                    watermark,
 *                                                    data-testid="pay-home") or
 *                                                    a server-rendered login
 *                                                    card whose expiry marker
 *                                                    follows the current MODE:
 *                                                      ok           → meta polo-session-state=expired (POL-308 shape)
 *                                                      expired-meta → same meta card (named posture for S05a)
 *                                                      expired-testid → pre-POL-308 card: ONLY
 *                                                                       data-testid="payment-session-entry"
 *                                                      persistent-expired → meta card EVEN FOR VALID
 *                                                                           sessions (never heals → renewal
 *                                                                           budget stop, S05b)
 *     GET  /icon.svg                                 monochrome site icon
 *     POST /api/auth/logout                          Bearer revocation (counted)
 *     POST /__control/*                              harness-only controls
 *                                                    (issue-ticket, expire-all,
 *                                                    mode, state)
 *   outside port (http://127.0.0.1:<outsidePort>)
 *     GET  /outside                                  records hits (external-
 *                                                    open observation)
 *
 * Cross-phase persistence: sessions + ticketsIssued + mode are written to
 * <stateFile> on every mutation and reloaded at startup, so the S06 restart
 * phase sees the SAME live session the first phase minted (a real admin keeps
 * its sessions across client restarts).
 *
 * Logging: request paths never carry fragments (the browser strips them), and
 * ticket/cookie VALUES are never written to logs — only presence/validity and
 * a sha256 prefix of the ticket. The polo_theme cookie VALUE is recorded (it
 * is a theme name, not a secret).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

export interface StubRequestLogEntry {
  ts: number
  method: string
  path: string
  origin: string | null
  cookieNames: string[]
  cookieValid: boolean | null
  poloTheme: string | null
  status: number
  note?: string
}

export interface StubOutsideHit {
  ts: number
  via: string
  userAgent: string
}

/** POO-326 U8: the payment modes above are untouched; the console-handoff
 * mirror (contract C1–C6) adds its own controls below. Every console route is
 * ADDITIVE — with no console traffic the payment behavior is byte-identical. */
export type StubMode = 'ok' | 'expired-meta' | 'expired-testid' | 'persistent-expired'

/** Issue-endpoint posture (contract C1 拒签 + 404 未升级). */
export type StubConsoleMode =
  | 'ok'
  | 'phone-missing'
  | 'creator-unqualified'
  | 'source-invalid'
  | 'rate-limited'
  | 'not-upgraded'

/** admin-entries response shape (contract C6). */
export type StubEntriesShape =
  | 'normal'
  | 'missing'
  | 'malformed'
  | 'target-not-included'
  | 'no-cancreate'

/** Enterprise landing decision (contract C4: 落点由后台按 canCreate 决定). */
export type StubConsoleLanding = 'overview' | 'create' | 'access'
/**
 * How the create page behaves after submit. `pushstate`/`full-page` are the
 * two contract jump styles (rule 07); `panel` mirrors the REAL staging
 * backend (预发实测): the submit stays on `/enterprise/create` and renders
 * the「企业已创建」success panel — no navigation at all — writing the same
 * `polo.product-spaces.refresh` receipt the real `acknowledge()` writes.
 */
export type StubCreateJumpMode = 'pushstate' | 'full-page' | 'panel'

export interface StubAdmin {
  adminOrigin: string
  outsideOrigin: string
  /** Resolves when both loopback servers are listening; rejects on bind errors. */
  ready: Promise<void>
  issueTicket: (psid: string) => { handoffUrl: string; ticketId: string; ticketSha256Prefix: string }
  expireAllSessions: () => void
  setMode: (mode: StubMode) => void
  getState: () => {
    mode: StubMode
    ticketsIssued: number
    liveSessions: number
    redeems: number
    logouts: number
    logoutsWithLiveSession: number
    themeCookieLast: string | null
    themeCookieHistory: Array<{ ts: number; value: string | null }>
    requests: StubRequestLogEntry[]
    outsideHits: StubOutsideHit[]
  }
  /** All ticket ids ever minted in this stub process (loaded from state on
   * restart). The ticket scanner in main.ts greps userData/config for these. */
  allTicketIds: () => string[]
  /** POO-326 U8: console-handoff controls and observation (contract C1–C6). */
  setConsoleMode: (mode: StubConsoleMode) => void
  setEntriesShape: (shape: StubEntriesShape) => void
  setConsoleLanding: (landing: StubConsoleLanding) => void
  setCreateJumpMode: (mode: StubCreateJumpMode) => void
  expireConsoleSessions: () => void
  getConsoleState: () => {
    consoleMode: StubConsoleMode
    entriesShape: StubEntriesShape
    consoleLanding: StubConsoleLanding
    createJumpMode: StubCreateJumpMode
    consoleIssues: number
    consoleIssuesByTarget: Record<string, number>
    consoleRedeems: number
    consoleLogouts: Array<{ client: string | null; live: boolean; ts: number }>
    liveEnterpriseSessions: number
    liveCreatorSessions: number
    consoleRequests: StubRequestLogEntry[]
    entriesRequests: number
  }
  close: () => Promise<void>
}

const TICKET_PREFIX_LOGGED = 10
const REQUEST_LOG_CAP = 900
const OUTSIDE_LOG_CAP = 100
// Upstream serializeSessionCookie: Max-Age=organizationConsoleSessionLifetimeSeconds
// (refreshTokenLifetimeSeconds). The exact horizon does not matter to any
// assertion — only that the cookie is PERSISTENT (survives an app restart),
// which the production contract has and the U1 stub lacked.
const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60

function maskTicketForLog(ticket: string): string {
  return `sha256:${createHash('sha256').update(ticket).digest('hex').slice(0, TICKET_PREFIX_LOGGED)}(len=${ticket.length})`
}

interface PersistedStubState {
  mode: StubMode
  ticketsIssued: number
  sessions: Array<{ token: string; psid: string; revoked: boolean }>
  ticketIds: string[]
  consoleSessions?: { enterprise: string[]; creator: string[] }
  createdEnterpriseSeq?: number
}

export function createStubAdmin(options: {
  adminPort: number
  outsidePort: number
  /** Path of the cross-phase state file (written on mutation, read at boot). */
  stateFile: string
  /** The ProductSpace id the harness Main seeds as the trusted active space —
   * the direct entry URL Main builds uses THIS id (`/pay/<psid>`, POO-281:
   * the payment center home = compute-goods page), so the stub's landing
   * route must serve exactly it. */
  productSpaceId: string
}): StubAdmin {
  const { adminPort, outsidePort, stateFile } = options
  const adminOrigin = `http://127.0.0.1:${adminPort}`
  const outsideOrigin = `http://127.0.0.1:${outsidePort}`
  const psid = options.productSpaceId
  const landingPath = `/pay/${psid}`

  const mode: { value: StubMode } = { value: 'ok' }
  /** ticket → { psid, redeemed } (single redeem per production contract) */
  const tickets = new Map<string, { psid: string; redeemed: boolean; issuedAt: number }>()
  /** cookie token → session */
  const sessions = new Map<string, { psid: string; revoked: boolean }>()
  const requests: StubRequestLogEntry[] = []
  const outsideHits: StubOutsideHit[] = []
  let ticketsIssued = 0
  let redeems = 0
  let logouts = 0
  let logoutsWithLiveSession = 0
  const themeCookieHistory: Array<{ ts: number; value: string | null }> = []
  let themeCookieLast: string | null = null

  // ── POO-326 U8: console-handoff state (contract C1–C6) ─────────────────
  const consoleMode: { value: StubConsoleMode } = { value: 'ok' }
  const entriesShape: { value: StubEntriesShape } = { value: 'normal' }
  const consoleLanding: { value: StubConsoleLanding } = { value: 'overview' }
  const createJumpMode: { value: StubCreateJumpMode } = { value: 'pushstate' }
  /** target → ticket (single redeem per production contract). */
  const consoleTickets = new Map<string, { target: 'enterprise' | 'creator'; redeemed: boolean }>()
  const enterpriseSessions = new Map<string, { revoked: boolean }>()
  const creatorSessions = new Map<string, { revoked: boolean }>()
  let consoleIssues = 0
  const consoleIssuesByTarget: Record<string, number> = { enterprise: 0, creator: 0 }
  let consoleRedeems = 0
  const consoleLogouts: Array<{ client: string | null; live: boolean; ts: number }> = []
  let entriesRequests = 0
  let createdEnterpriseSeq = 0

  // ── cross-phase persistence (S06: the admin keeps its sessions) ─────────
  const persistState = () => {
    try {
      const payload: PersistedStubState = {
        mode: mode.value,
        ticketsIssued,
        sessions: [...sessions.entries()].map(([token, s]) => ({ token, psid: s.psid, revoked: s.revoked })),
        ticketIds: [...tickets.keys()],
        consoleSessions: {
          enterprise: [...enterpriseSessions.keys()],
          creator: [...creatorSessions.keys()],
        },
        createdEnterpriseSeq,
      }
      writeFileSync(stateFile, JSON.stringify(payload))
    } catch {
      // Evidence-only persistence; a failed write degrades the restart phase
      // (its checks will fail loudly), never the current phase.
    }
  }
  try {
    if (existsSync(stateFile)) {
      const restored = JSON.parse(readFileSync(stateFile, 'utf-8')) as PersistedStubState
      for (const s of restored.sessions ?? []) sessions.set(s.token, { psid: s.psid, revoked: s.revoked })
      for (const t of restored.ticketIds ?? []) {
        if (!tickets.has(t)) tickets.set(t, { psid, redeemed: true, issuedAt: 0 })
      }
      ticketsIssued = restored.ticketsIssued ?? 0
      for (const token of restored.consoleSessions?.enterprise ?? []) enterpriseSessions.set(token, { revoked: false })
      for (const token of restored.consoleSessions?.creator ?? []) creatorSessions.set(token, { revoked: false })
      createdEnterpriseSeq = restored.createdEnterpriseSeq ?? 0
      // The restart phase must observe the healed posture; a phase that ends
      // in a non-ok mode is a harness bug — surface it by KEEPING the mode and
      // letting the restore checks fail loudly.
      mode.value = restored.mode ?? 'ok'
    }
  } catch {
    // Corrupt state file → start clean; the restore phase's checks will tell.
  }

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
    const cookies = parseCookies(req)
    const theme = typeof cookies['polo_theme'] === 'string' && cookies['polo_theme'].length > 0
      ? cookies['polo_theme']
      : null
    if (theme !== null && theme !== themeCookieLast) {
      themeCookieLast = theme
      themeCookieHistory.push({ ts: Date.now(), value: theme })
    }
    requests.push({
      ts: Date.now(),
      method: req.method ?? '?',
      path,
      origin: req.headers.origin ?? null,
      cookieNames: Object.keys(cookies),
      cookieValid,
      poloTheme: theme,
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
  // The site icon rides as a data: URL — the production TopBar's mask-icon
  // contract (and the production CSP) only accepts https:/data: favicons, and
  // a loopback http stub icon can never qualify. POL-308 ships a real https
  // /icon.svg; the data: URL is the harness-faithful equivalent.
  const iconDataUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(iconSvg)

  const handoffPage = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>积分与用量</title>
<link rel="icon" type="image/svg+xml" href="${iconDataUrl}">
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

  /** The theme the page was SERVED with (server reads polo_theme; POL-308
   * parity) plus a client-side document.cookie readback. */
  const payHomePage = (servedTheme: string | null) => `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>积分与用量</title>
<link rel="icon" type="image/svg+xml" href="${iconDataUrl}">
</head>
<body data-page="pay-home" data-served-theme="${servedTheme ?? ''}">
<div class="pay-topbar"><span class="pay-brand">积分与用量</span><span class="pay-chip" id="pay-theme-chip">theme: ${servedTheme ?? 'default'}</span></div>
<div class="pay-shell">
  <aside class="pay-sidebar">
    <div class="pay-side-item pay-side-active">算力商品</div>
    <div class="pay-side-item">积分余额</div>
    <div class="pay-side-item">订单记录</div>
    <div class="pay-side-item">套餐管理</div>
  </aside>
  <main class="pay-main">
    <h1>积分与用量</h1>
    <div data-testid="pay-home">pay-home-ok</div>
    <div class="pay-stub-watermark" data-testid="pay-stub-watermark">STUB · POO-259 E2E · 非生产页面</div>
    <div id="controls">
      <a id="ctl-same-origin" href="${landingPath}?again=1">同源导航</a>
      <a id="ctl-cross-origin" href="${outsideOrigin}/outside?via=plain-cross-origin-link">跨源链接</a>
      <a id="ctl-blank" target="_blank" href="${outsideOrigin}/outside?via=target-blank">新开标签</a>
      <button id="ctl-window-open" type="button">window.open 外部</button>
      <button id="ctl-window-open-file" type="button">window.open file</button>
      <a id="ctl-file" href="file:///etc/hosts">file 链接</a>
    </div>
  </main>
</div>
<script>
window.__payLoadedAt = Date.now()
window.__payDocumentCookie = document.cookie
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
<style>
  /* Rough real-pay-shell silhouette so window screenshots are legible.
     Dark/light follow the SERVED theme (the stub reads polo_theme server-side,
     POL-308 parity). Deliberately NOT the production design — watermarked. */
  html, body { margin: 0; height: 100%; font-family: system-ui, sans-serif; }
  body[data-served-theme="dark"] { background: #0b1220; color: #dbe4f3; }
  body[data-served-theme="dark"] .pay-topbar { background: #101a2e; border-color: #1d2b47; }
  body[data-served-theme="dark"] .pay-sidebar { background: #0e1830; border-color: #1d2b47; }
  body[data-served-theme="dark"] .pay-side-item.pay-side-active { background: #1b2a49; color: #fff; }
  .pay-topbar { display: flex; justify-content: space-between; align-items: center;
    padding: 0 20px; height: 48px; border-bottom: 1px solid #e2e8f0; background: #f8fafc; }
  .pay-brand { font-weight: 600; }
  .pay-chip { font-size: 12px; color: #64748b; border: 1px solid #cbd5e1; border-radius: 999px; padding: 2px 10px; }
  .pay-shell { display: flex; height: calc(100% - 48px); }
  .pay-sidebar { width: 200px; border-right: 1px solid #e2e8f0; background: #ffffff;
    padding-top: 12px; }
  .pay-side-item { padding: 10px 20px; font-size: 14px; color: #475569; }
  .pay-side-active { background: #eff4ff; color: #1d4ed8; border-radius: 8px; margin: 0 8px; padding: 10px 12px; }
  .pay-main { flex: 1; padding: 24px 32px; position: relative; }
  .pay-stub-watermark { position: absolute; right: 16px; bottom: 12px; font-size: 11px;
    letter-spacing: 1px; color: #b91c1c; border: 1px dashed #b91c1c; padding: 3px 8px; border-radius: 6px; }
  #controls { margin-top: 24px; display: flex; flex-wrap: wrap; gap: 12px; font-size: 13px; }
  #controls a, #controls button { color: inherit; }
</style>
</body>
</html>`

  /** Login-card variant: `withMeta=false` renders ONLY the payment-session-entry
   * test id (pre-POL-308 admin posture). */
  const loginCardPage = (withMeta: boolean) => `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>积分与用量</title>
<link rel="icon" type="image/svg+xml" href="${iconDataUrl}">
${withMeta ? '<meta name="polo-session-state" content="expired">' : ''}
</head>
<body data-page="login-card">
<div class="pay-topbar"><span class="pay-brand">积分与用量</span></div>
<div class="pay-login-wrap">
  <div data-testid="payment-session-entry">登录后查看积分与用量</div>
  <div class="pay-stub-watermark">STUB · POO-259 E2E · 非生产页面</div>
</div>
<style>
  html, body { margin: 0; height: 100%; font-family: system-ui, sans-serif; }
  .pay-topbar { display: flex; align-items: center; padding: 0 20px; height: 48px;
    border-bottom: 1px solid #e2e8f0; background: #f8fafc; }
  .pay-brand { font-weight: 600; }
  .pay-login-wrap { display: flex; flex-direction: column; align-items: center; gap: 16px;
    justify-content: center; height: calc(100% - 48px); font-size: 15px; }
  .pay-stub-watermark { font-size: 11px; letter-spacing: 1px; color: #b91c1c;
    border: 1px dashed #b91c1c; padding: 3px 8px; border-radius: 6px; }
</style>
</body>
</html>`

  /* ── POO-326 U8 console pages (contract C3/C5, rule 07/10) ──────────── */

  const consoleChrome = (title: string, body: string, extraHead = '') => `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${title}</title>
<link rel="icon" type="image/svg+xml" href="${iconDataUrl}">
${extraHead}
</head>
<body data-page="console">
${body}
<div class="pay-stub-watermark">STUB · POO-326 E2E · 非生产页面</div>
<script>
window.__consoleLoadedAt = Date.now()
</script>
<style>
  html, body { margin: 0; height: 100%; font-family: system-ui, sans-serif; }
  .console-topbar { display: flex; align-items: center; gap: 12px; padding: 0 20px; height: 48px;
    border-bottom: 1px solid #e2e8f0; background: #f8fafc; }
  .console-main { padding: 24px 32px; font-size: 14px; }
  .console-main h1 { font-size: 18px; margin: 0 0 16px; }
  .pay-stub-watermark { position: fixed; right: 16px; bottom: 12px; font-size: 11px; color: #b91c1c;
    border: 1px dashed #b91c1c; padding: 3px 8px; border-radius: 6px; }
  .console-actions { margin-top: 16px; display: flex; gap: 12px; }
</style>
</body>
</html>`

  /** The two login pages (contract C5): the expired meta is the DEFAULT; the
   * in-page logout lands here WITH `?signedOut=1` and WITHOUT the marker. */
  const consoleLoginPage = (side: 'enterprise' | 'creator', search: string) => {
    const withMeta = !search.includes('signedOut=1')
    const testid = side === 'creator' ? 'creator-login' : 'enterprise-login'
    return consoleChrome(side === 'creator' ? '创作者登录' : '企业后台登录', `
<div class="console-topbar"><span class="pay-brand">${side === 'creator' ? '创作者中心' : '企业管理后台'} · 登录</span></div>
<div class="console-main">
  <div data-testid="${testid}">${side === 'creator' ? '登录创作者中心（手机验证码）' : '登录企业管理后台（手机验证码）'}</div>
  <div id="ctl-signout-note" style="margin-top:8px;color:#64748b">${withMeta ? '' : '已退出登录（signedOut=1）'}</div>
</div>`, withMeta ? '<meta name="polo-session-state" content="expired">' : '')
  }

  /** The handoff landing page (contract C3): read the fragment once, erase
   * it, redeem, replace to redirectPath; failure is terminal (no auto-login). */
  const consoleHandoffPage = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>控制台交接</title></head>
<body data-page="console-handoff">
<div id="msg">正在打开控制台…</div>
<pre id="err" hidden style="color:#b00"></pre>
<script>
(function () {
  var m = location.hash.match(/ticket=([A-Za-z0-9._-]+)/)
  var ticket = m ? m[1] : ''
  window.__consoleHandoff = { ticketPresent: Boolean(ticket), stage: 'init', fragmentDropped: false }
  history.replaceState(null, '', location.pathname + location.search)
  window.__consoleHandoff.fragmentDropped = location.hash === ''
  fetch('/api/auth/console-handoff/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ ticket: ticket })
  }).then(function (r) { return r.json() }).then(function (d) {
    window.__consoleHandoff.stage = 'redeem-answered'
    if (d && d.status === 'claimed' && typeof d.redirectPath === 'string') {
      window.__consoleHandoff.redirectPath = d.redirectPath
      window.location.replace(d.redirectPath)
    } else {
      window.__consoleHandoff.stage = 'error'
      document.getElementById('msg').hidden = true
      var err = document.getElementById('err')
      err.hidden = false
      err.textContent = 'handoff failed: ' + JSON.stringify(d) + ' —— 回 Polo 客户端重新打开'
    }
  }).catch(function (e) {
    window.__consoleHandoff.stage = 'error'
    document.getElementById('msg').hidden = true
    var err = document.getElementById('err')
    err.hidden = false
    err.textContent = String(e)
  })
})()
</script>
</body>
</html>`

  /** The enterprise create page (rule 07 + 预发实测 panel mode): in the jump
   * modes 提交 pushes (or assigns) to /enterprise/org-<fresh>/overview —
   * BOTH jump styles are contract paths. In `panel` mode the submit NEVER
   * navigates: after a 1.5s artificial POST latency (longer than the shipped
   * [0,300,1000]ms probe burst, mirroring the real-device timing) it renders
   * the「企业已创建」success panel with the real backend's DOM markers
   * (`enterprise-create-success` / `enterprise-create-continue`) and writes
   * the `polo.product-spaces.refresh` receipt exactly like the real
   * `acknowledge()`. */
  const enterpriseCreatePage = (mode: StubCreateJumpMode) => `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>新建企业</title></head>
<body data-page="enterprise-create">
<div class="console-topbar"><span class="pay-brand">新建企业空间</span></div>
<div class="console-main">
  <h1>创建企业</h1>
  <div data-testid="enterprise-create">企业创建页（STUB）</div>
  <div class="console-actions">
    ${mode === 'panel'
      ? '<button id="ctl-create-submit-panel" type="button" data-testid="create-submit-panel">提交（成功面板，不跳转）</button>'
      : '<button id="ctl-create-submit" type="button" data-testid="create-submit">提交（pushState 跳转）</button>\n    <button id="ctl-create-submit-full" type="button" data-testid="create-submit-full">提交（整页跳转）</button>'}
  </div>
</div>
<script>
(function () {
  function freshPath() {
    var n = (window.__createCount = (window.__createCount || 0) + 1)
    return '/enterprise/org-stub-' + n + '/overview'
  }
  ${mode === 'panel' ? `document.getElementById('ctl-create-submit-panel').addEventListener('click', function () {
    var id = 'org-stub-' + (window.__createCount = (window.__createCount || 0) + 1)
    // The real backend resolves the POST in ~1s on staging — AFTER the
    // client's shipped 1s probe burst has ended and with NO navigation
    // events at all. Only the sustained create-page poll can catch this.
    setTimeout(function () {
      try {
        window.localStorage.setItem('polo.product-spaces.refresh', JSON.stringify({
          state: 'created', enterpriseId: id, productSpaceId: 'space-' + id, createdAt: new Date().toISOString()
        }))
      } catch (e) { /* the panel still renders; the receipt is just unreadable */ }
      document.body.setAttribute('data-page', 'enterprise-create-success')
      document.querySelector('.console-main').innerHTML =
        '<h1>企业已创建</h1>' +
        '<div data-testid="enterprise-create-success">' +
        '<p>' + id + ' 已准备完成。</p>' +
        '<a data-testid="enterprise-create-continue" href="/enterprise/' + id + '/overview">继续配置企业</a>' +
        '</div>'
    }, 1500)
  })` : `document.getElementById('ctl-create-submit').addEventListener('click', function () {
    history.pushState(null, '', freshPath())
    // The production SPA would re-render; the stub paints the overview DOM.
    document.body.setAttribute('data-page', 'enterprise-overview')
    document.querySelector('.console-main').innerHTML = '<h1>企业概览</h1><div data-testid="enterprise-overview">overview after pushState</div>'
  })
  document.getElementById('ctl-create-submit-full').addEventListener('click', function () {
    window.location.assign(freshPath() + '?via=full-page')
  })`}
})()
</script>
</body>
</html>`

  const enterpriseConsolePage = (path: string) => consoleChrome('企业管理后台', `
<div class="console-topbar"><span class="pay-brand">企业管理后台</span><span style="color:#64748b">${path}</span></div>
<div class="console-main">
  <h1>企业概览</h1>
  <div data-testid="enterprise-console">enterprise-console-ok</div>
  <div class="console-actions">
    <a id="ctl-download" href="/invoice.csv" data-testid="download-invoice">下载发票</a>
    <button id="ctl-console-logout" type="button" data-testid="console-logout">退出登录</button>
    <a id="ctl-newwin-same" target="_blank" href="/new-window/same-origin">同源新窗口</a>
  </div>
</div>
<script>
document.getElementById('ctl-console-logout').addEventListener('click', function () {
  fetch('/api/auth/logout', { method: 'POST', headers: { 'x-logout-client': 'enterprise-admin' }, credentials: 'same-origin' })
    .finally(function () { window.location.assign('/enterprise/login?signedOut=1') })
})
</script>`)

  const creatorCenterPage = consoleChrome('创作者中心', `
<div class="console-topbar"><span class="pay-brand">创作者中心</span></div>
<div class="console-main">
  <h1>创作者中心</h1>
  <div data-testid="creator-center">creator-center-ok</div>
</div>`)

  const sameOriginNewWindowPage = (via: string) => consoleChrome('同源新窗口', `
<div class="console-main"><div data-testid="same-origin-new-window">same-origin new window (via=${via})</div></div>`)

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
      const ticketId = mintTicket(psid)
      sendJson(res, 200, { handoffUrl: `${adminOrigin}/pay/handoff#ticket=${ticketId}`, ticketSha256Prefix: maskTicketForLog(ticketId), landingPath })
      return
    }
    if (path === '/__control/expire-all' && req.method === 'POST') {
      let n = 0
      for (const session of sessions.values()) {
        if (!session.revoked) { session.revoked = true; n += 1 }
      }
      persistState()
      sendJson(res, 200, { revoked: n })
      return
    }
    if (path === '/__control/mode' && req.method === 'POST') {
      const body = await readJson(req)
      const requested = body?.mode
      if (requested === 'ok' || requested === 'expired-meta' || requested === 'expired-testid' || requested === 'persistent-expired') {
        mode.value = requested
        persistState()
      }
      sendJson(res, 200, { mode: mode.value })
      return
    }
    if (path === '/__control/state' && req.method === 'GET') {
      sendJson(res, 200, {
        mode: mode.value,
        ticketsIssued,
        liveSessions: [...sessions.values()].filter(s => !s.revoked).length,
        redeems,
        logouts,
        logoutsWithLiveSession,
        themeCookieLast,
        themeCookieHistory,
        requests: requests.slice(-160),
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
      record.redeemed = true
      redeems += 1
      const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')
      sessions.set(token, { psid: record.psid, revoked: false })
      persistState()
      logRequest(req, path, 200, null, `claimed ticket ${maskTicketForLog(ticket)}; persistent session cookie issued`)
      sendJson(res, 200, { status: 'claimed', redirectPath: landingPath }, {
        'Set-Cookie': `organization_session=${token}; Path=/; Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Strict`,
      })
      return
    }

    // Landing route: EXACTLY `/pay/<psid>` (the payment center home), with
    // `/pay/handoff` excluded — the handoff page is served by its own exact
    // route ABOVE, and the negative lookahead keeps that guarantee local to
    // this regex even if the route order above ever changes. Exact matching
    // on purpose — `/pay/<psid>` is a prefix of any deeper /pay/… URL, and
    // only the bare landing path is the entry POO-281 points at.
    const landingMatch = /^\/pay\/(?!handoff$)[A-Za-z0-9._-]+$/.exec(path)
    if (landingMatch && req.method === 'GET') {
      const token = readSessionToken(req)
      const valid = sessionValid(token)
      const forceExpired = mode.value === 'persistent-expired'
      const servedTheme = themeCookieLast
      if (valid && !forceExpired) {
        logRequest(req, path + search, 200, true, `valid session${mode.value === 'expired-testid' ? ' (ok page; testid mode affects only expired cards)' : ''}`)
        sendHtml(res, payHomePage(servedTheme))
        return
      }
      // Expired: the card variant follows the mode. 'expired-testid' is the
      // pre-POL-308 posture (test id ONLY, no meta); every other expired
      // posture renders the POL-308 meta + entry test id.
      const withMeta = mode.value !== 'expired-testid'
      logRequest(req, path + search, 200, valid, `login card (mode=${mode.value}, meta=${withMeta}${forceExpired ? ', forced for a VALID session' : ''})`)
      sendHtml(res, loginCardPage(withMeta))
      return
    }

    if (path === '/icon.svg' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' })
      res.end(iconSvg)
      return
    }

    // ── POO-326 U8: console-handoff mirror (contract C1–C6) ─────────────
    // ADDITIVE to the payment routes; exact routes first, then prefixes.

    if (path === '/__control/console-mode' && req.method === 'POST') {
      const body = await readJson(req)
      const requested = body?.mode
      const allowed = ['ok', 'phone-missing', 'creator-unqualified', 'source-invalid', 'rate-limited', 'not-upgraded']
      if (allowed.includes(String(requested))) consoleMode.value = requested as StubConsoleMode
      sendJson(res, 200, { consoleMode: consoleMode.value })
      return
    }
    if (path === '/__control/entries-shape' && req.method === 'POST') {
      const body = await readJson(req)
      const requested = body?.shape
      const allowed = ['normal', 'missing', 'malformed', 'target-not-included', 'no-cancreate']
      if (allowed.includes(String(requested))) entriesShape.value = requested as StubEntriesShape
      sendJson(res, 200, { entriesShape: entriesShape.value })
      return
    }
    if (path === '/__control/console-landing' && req.method === 'POST') {
      const body = await readJson(req)
      const requested = body?.landing
      const allowed = ['overview', 'create', 'access']
      if (allowed.includes(String(requested))) consoleLanding.value = requested as StubConsoleLanding
      sendJson(res, 200, { consoleLanding: consoleLanding.value })
      return
    }
    if (path === '/__control/create-jump-mode' && req.method === 'POST') {
      const body = await readJson(req)
      const requested = body?.mode
      if (requested === 'pushstate' || requested === 'full-page' || requested === 'panel') createJumpMode.value = requested
      sendJson(res, 200, { createJumpMode: createJumpMode.value })
      return
    }
    if (path === '/__control/expire-console-sessions' && req.method === 'POST') {
      let n = 0
      for (const session of enterpriseSessions.values()) { if (!session.revoked) { session.revoked = true; n += 1 } }
      for (const session of creatorSessions.values()) { if (!session.revoked) { session.revoked = true; n += 1 } }
      persistState()
      sendJson(res, 200, { revoked: n })
      return
    }

    // C6: GET /api/me/admin-entries — five shapes via the entries control.
    if (path === '/api/me/admin-entries' && req.method === 'GET') {
      await drain(req)
      entriesRequests += 1
      const bearer = (req.headers.authorization ?? '').startsWith('Bearer ')
      logRequest(req, path, bearer ? 200 : 401, null, `entries shape=${entriesShape.value}`)
      if (!bearer) {
        sendJson(res, 401, { status: 'error', code: 'unauthorized' })
        return
      }
      const base = {
        enterprise: {
          visible: true,
          entry: '/enterprise/org-fixture/members',
          enterprises: [{ enterpriseId: 'org-fixture', role: 'owner' }],
        },
        creator: { visible: true, qualification: 'active', entry: '/creator-center' },
      }
      if (entriesShape.value === 'missing') {
        // Not-upgraded backend: no consoleHandoff at all, no canCreate.
        sendJson(res, 200, {
          enterprise: { visible: true, entry: '/enterprise/org-fixture/members' },
          creator: { visible: true, qualification: 'active', entry: '/creator-workbench/login' },
        })
        return
      }
      // canCreate rides INSIDE the enterprise object (the wire contract the
      // AdminClient schema parses — adminEntries.enterprise.canCreate); a
      // top-level canCreate is an unknown key and normalizes away.
      const upgradedBase = {
        enterprise: { ...base.enterprise, canCreate: true },
        creator: base.creator,
      }
      if (entriesShape.value === 'malformed') {
        sendJson(res, 200, { ...upgradedBase, consoleHandoff: { landing: 42, targets: 'enterprise' } })
        return
      }
      if (entriesShape.value === 'target-not-included') {
        // 「目标不在列表」excludes the ENTERPRISE side — the requested target
        // of this shape's S08 scenario — so its entry falls back and mints
        // nothing (requested-target-missing semantics, contract C6).
        sendJson(res, 200, { ...upgradedBase, consoleHandoff: { landing: '/console/handoff', targets: ['creator'] } })
        return
      }
      sendJson(res, 200, { ...upgradedBase, consoleHandoff: { landing: '/console/handoff', targets: ['enterprise', 'creator'] } })
      return
    }

    // C1: POST /api/auth/console-handoff/issue — Bearer-gated, mode-driven.
    if (path === '/api/auth/console-handoff/issue' && req.method === 'POST') {
      const authHeader = req.headers.authorization ?? ''
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
      if (!bearer) {
        logRequest(req, path, 401, null, 'issue without Bearer')
        sendJson(res, 401, { errorCode: 'unauthorized' })
        return
      }
      const body = await readJson(req)
      const target = body?.target
      if (target !== 'enterprise' && target !== 'creator') {
        logRequest(req, path, 400, null, `issue bad target ${String(target)}`)
        sendJson(res, 400, { errorCode: 'VALIDATION_ERROR' })
        return
      }
      consoleIssues += 1
      consoleIssuesByTarget[target] = (consoleIssuesByTarget[target] ?? 0) + 1
      if (consoleMode.value === 'phone-missing' && target === 'enterprise') {
        logRequest(req, path, 403, null, 'issue refused: phone_verification_required')
        sendJson(res, 403, { errorCode: 'phone_verification_required' })
        return
      }
      if (consoleMode.value === 'creator-unqualified' && target === 'creator') {
        logRequest(req, path, 403, null, 'issue refused: creator_qualification_required')
        sendJson(res, 403, { errorCode: 'creator_qualification_required' })
        return
      }
      if (consoleMode.value === 'source-invalid') {
        logRequest(req, path, 401, null, 'issue refused: source_session_invalid')
        sendJson(res, 401, { errorCode: 'source_session_invalid' })
        return
      }
      if (consoleMode.value === 'rate-limited') {
        logRequest(req, path, 429, null, 'issue refused: rate_limited')
        sendJson(res, 429, { errorCode: 'rate_limited' })
        return
      }
      if (consoleMode.value === 'not-upgraded') {
        logRequest(req, path, 404, null, 'issue refused: not upgraded')
        sendJson(res, 404, { error: 'not_found' })
        return
      }
      const ticket = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')
      consoleTickets.set(ticket, { target, redeemed: false })
      persistState()
      logRequest(req, path, 200, null, `issued console ticket for ${target}`)
      sendJson(res, 200, {
        ticket,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        // The ticket binds THE fixture desktop account — the same id every
        // harness fixture (host pages + orchestrators) trusts. The desktop
        // side re-checks this field against its trusted account (production
        // console-handoff semantics), so it must not drift to a local alias.
        accountId: 'fixture-account',
        target,
      })
      return
    }

    // C2: POST /api/auth/console-handoff/redeem — same-origin only.
    if (path === '/api/auth/console-handoff/redeem' && req.method === 'POST') {
      const origin = req.headers.origin ?? null
      if (origin !== adminOrigin) {
        await drain(req)
        logRequest(req, path, 403, null, `console redeem origin mismatch: ${origin ?? '(none)'}`)
        sendJson(res, 403, { status: 'error', code: 'origin_mismatch' })
        return
      }
      const body = await readJson(req)
      const ticket = typeof body?.ticket === 'string' ? body.ticket : ''
      const record = consoleTickets.get(ticket)
      if (!record || record.redeemed) {
        logRequest(req, path, 401, null, `console redeem failed (${record ? 'redeemed' : 'unknown'})`)
        sendJson(res, 401, { status: 'error', code: record ? 'ticket_redeemed' : 'ticket_invalid' })
        return
      }
      record.redeemed = true
      consoleRedeems += 1
      const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')
      const cookieName = record.target === 'creator' ? 'creator_session' : 'enterprise_session'
      if (record.target === 'creator') creatorSessions.set(token, { revoked: false })
      else enterpriseSessions.set(token, { revoked: false })
      persistState()
      // C4: the landing decision is the BACKEND's (client never chooses).
      const redirectPath = record.target === 'creator'
        ? '/creator-center'
        : consoleLanding.value === 'create'
          ? '/enterprise/create'
          : consoleLanding.value === 'access'
            ? '/enterprise/access'
            : '/enterprise/org-fixture/overview'
      logRequest(req, path, 200, null, `console claimed; ${cookieName} issued → ${redirectPath}`)
      sendJson(res, 200, { status: 'claimed', target: record.target, redirectPath }, {
        'Set-Cookie': `${cookieName}=${token}; Path=/; Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Strict`,
      })
      return
    }

    // C3: GET /console/handoff — the landing page.
    if (path === '/console/handoff' && req.method === 'GET') {
      logRequest(req, path, 200, null, 'console handoff page (fragment never sent)')
      sendHtml(res, consoleHandoffPage)
      return
    }

    // C5: the two login pages (expired meta default; signedOut=1 clears it).
    if (path === '/enterprise/login' && req.method === 'GET') {
      logRequest(req, path + search, 200, null, `enterprise login page (signedOut=${search.includes('signedOut=1')})`)
      sendHtml(res, consoleLoginPage('enterprise', search))
      return
    }
    if (path === '/creator-workbench/login' && req.method === 'GET') {
      logRequest(req, path + search, 200, null, `creator login page (signedOut=${search.includes('signedOut=1')})`)
      sendHtml(res, consoleLoginPage('creator', search))
      return
    }

    // rule 06: the create page is PUBLIC (phone verification rides it too).
    if (path === '/enterprise/create' && req.method === 'GET') {
      logRequest(req, path + search, 200, null, `enterprise create page (${createJumpMode.value})`)
      sendHtml(res, enterpriseCreatePage(createJumpMode.value))
      return
    }
    if (path === '/enterprise/access' && req.method === 'GET') {
      logRequest(req, path + search, 200, null, 'enterprise access explanation page')
      sendHtml(res, consoleChrome('企业访问说明', `
<div class="console-topbar"><span class="pay-brand">关于企业空间</span></div>
<div class="console-main"><div data-testid="enterprise-access">说明页（无权限说明）</div></div>`))
      return
    }

    // The enterprise console tree: any other /enterprise/… page (the Main
    // gate's enterprise prefix) needs the enterprise session.
    if (path.startsWith('/enterprise/') && req.method === 'GET') {
      const token = parseCookies(req)['enterprise_session'] ?? null
      const valid = typeof token === 'string' && enterpriseSessions.get(token)?.revoked === false
      if (!valid) {
        logRequest(req, path + search, 200, false, 'enterprise page without session → login card')
        sendHtml(res, consoleLoginPage('enterprise', ''))
        return
      }
      logRequest(req, path + search, 200, true, 'enterprise console page')
      sendHtml(res, enterpriseConsolePage(path))
      return
    }

    // rule 04: the creator center requires the creator session.
    if (path === '/creator-center' && req.method === 'GET') {
      const token = parseCookies(req)['creator_session'] ?? null
      const valid = typeof token === 'string' && creatorSessions.get(token)?.revoked === false
      if (!valid) {
        logRequest(req, path, 200, false, 'creator center without session → login card')
        sendHtml(res, consoleLoginPage('creator', ''))
        return
      }
      logRequest(req, path, 200, true, 'creator center page')
      sendHtml(res, creatorCenterPage)
      return
    }

    // rule 12: the same-origin new-window target stays in-tab.
    if (path === '/new-window/same-origin' && req.method === 'GET') {
      logRequest(req, path + search, 200, null, 'same-origin new window page')
      sendHtml(res, sameOriginNewWindowPage(search.replace('?via=', '').replace('via=', '')))
      return
    }

    // rule 13: the invoice download rides Content-Disposition: attachment.
    if (path === '/invoice.csv' && req.method === 'GET') {
      logRequest(req, path, 200, null, 'invoice attachment')
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="invoice.csv"',
        'Cache-Control': 'no-store',
      })
      res.end('invoice_id,amount\nINV-1,42\n')
      return
    }

    if (path === '/api/auth/logout' && req.method === 'POST') {
      await drain(req)
      const auth = req.headers.authorization ?? ''
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : null
      logouts += 1
      const live = bearer !== null && sessions.get(bearer)?.revoked === false
      if (live) sessions.get(bearer!)!.revoked = true
      if (live) logoutsWithLiveSession += 1
      // POO-326 (contract C2/C5 + rule 14): the console pages log out with
      // the side cookie and the x-logout-client header — revoke THAT side's
      // session too, and record the client for the harness assertions.
      const logoutClient = typeof req.headers['x-logout-client'] === 'string'
        ? req.headers['x-logout-client']
        : null
      if (logoutClient === 'enterprise-admin' || logoutClient === 'creator-workbench') {
        // The side logout mirrors the REAL backend semantics: the console
        // session is ACCOUNT-level per side, so a logout invalidates EVERY
        // token that side ever minted (not just the cookie's latest one —
        // the harness scenarios mint several sessions before logging out).
        const sideMap = logoutClient === 'enterprise-admin' ? enterpriseSessions : creatorSessions
        let sideLive = false
        for (const record of sideMap.values()) {
          if (!record.revoked) {
            record.revoked = true
            sideLive = true
          }
        }
        consoleLogouts.push({ client: logoutClient, live: sideLive, ts: Date.now() })
        persistState()
        logRequest(req, path + '?client=' + logoutClient, 200, sideLive, `console logout (${logoutClient})`)
        sendJson(res, 200, { ok: true })
        return
      }
      persistState()
      logRequest(req, path, 200, bearer !== null ? live : null, live ? 'bearer session revoked' : 'bearer unknown/absent → ok')
      sendJson(res, 200, { ok: true })
      return
    }

    logRequest(req, path, 404, null, 'no route')
    sendJson(res, 404, { status: 'error', code: 'not_found' })
  }

  const mintTicket = (ticketPsid: string): string => {
    const ticketId = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')
    tickets.set(ticketId, { psid: ticketPsid, redeemed: false, issuedAt: Date.now() })
    ticketsIssued += 1
    persistState()
    return ticketId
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
    issueTicket: (ticketPsid: string) => {
      const ticketId = mintTicket(ticketPsid)
      return {
        handoffUrl: `${adminOrigin}/pay/handoff#ticket=${ticketId}`,
        ticketId,
        ticketSha256Prefix: maskTicketForLog(ticketId),
      }
    },
    expireAllSessions: () => {
      for (const session of sessions.values()) session.revoked = true
      persistState()
    },
    setMode: next => { mode.value = next; persistState() },
    getState: () => ({
      mode: mode.value,
      ticketsIssued,
      liveSessions: [...sessions.values()].filter(s => !s.revoked).length,
      redeems,
      logouts,
      logoutsWithLiveSession,
      themeCookieLast,
      themeCookieHistory,
      requests: requests.slice(-160),
      outsideHits: outsideHits.slice(-50),
    }),
    allTicketIds: () => [...tickets.keys()],
    setConsoleMode: next => { consoleMode.value = next; persistState() },
    setEntriesShape: shape => { entriesShape.value = shape; persistState() },
    setConsoleLanding: landing => { consoleLanding.value = landing; persistState() },
    setCreateJumpMode: mode => { createJumpMode.value = mode; persistState() },
    expireConsoleSessions: () => {
      for (const session of enterpriseSessions.values()) session.revoked = true
      for (const session of creatorSessions.values()) session.revoked = true
      persistState()
    },
    getConsoleState: () => ({
      consoleMode: consoleMode.value,
      entriesShape: entriesShape.value,
      consoleLanding: consoleLanding.value,
      createJumpMode: createJumpMode.value,
      consoleIssues,
      consoleIssuesByTarget: { ...consoleIssuesByTarget },
      consoleRedeems,
      consoleLogouts: consoleLogouts.slice(-20),
      liveEnterpriseSessions: [...enterpriseSessions.values()].filter(s => !s.revoked).length,
      liveCreatorSessions: [...creatorSessions.values()].filter(s => !s.revoked).length,
      consoleRequests: requests.filter(r =>
        r.path.startsWith('/console/') || r.path.startsWith('/enterprise') || r.path.startsWith('/creator')
        || r.path.includes('console-handoff') || r.path === '/api/me/admin-entries' || r.path.includes('logout?client=')
      ).slice(-80),
      entriesRequests,
    }),
    close: async () => {
      persistState()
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
