'use strict'
// P3 probe for the POO-265 Plan — a throwaway feasibility experiment, not repo code.
// Runs with the dev worktree's Electron (39.2.7):  node_modules/.bin/electron <this file>
//
// Questions (Plan decision F + J, order-of-work row P3):
//  T1/T2  Is a scheme handler installed on ONE session invisible to other sessions?
//  T3     Does the handler's request carry an initiator (webContentsId / frame / referrer)?
//         Do subresources, same-origin fetch and child frames work from a polo-file: document?
//  T4     Does a `Content-Security-Policy: frame-src polo-file:` header on the HTML response
//         block a remote child frame? Does `will-frame-navigate` fire for child frames?
//  T5     Does a page-initiated polo-file: link fire `will-navigate`? (If yes, the global guard
//         in webview-security.ts:701-743 would block in-page links inside a file tab.)
//  T6     Can an http page loaded in the same session read polo-file: resources?
//  T7     URL shape: does Chromium normalise `..` before the handler sees it? Does an encoded
//         slash (`%2F`) survive, and does realpath catch the resulting escape?
const { app, BrowserWindow, protocol, session } = require('electron')
const fs = require('fs')
const http = require('http')
const path = require('path')

const BASE = __dirname
const SITE = path.join(BASE, 'site') // the registered subtree
const SECRET = path.join(BASE, 'secret.txt') // outside the subtree
const PARTITION = 'browser-file-tab'
let GUARD = false // when true, mimic webview-security.ts:701-743 (http/https only)

const events = []
const log = (tag, obj) => console.log(tag + ' ' + JSON.stringify(obj))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Probe windows are created and destroyed one after another; without this listener the app
// quits as soon as the first (hidden) window closes.
app.on('window-all-closed', () => {})

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'polo-file',
    privileges: { standard: true, secure: false, supportFetchAPI: true, corsEnabled: false, stream: true },
  },
])

// polo-file://local/<path segments, percent-encoded>
function toPath(urlStr) {
  const u = new URL(urlStr)
  return '/' + u.pathname.split('/').filter(Boolean).map(decodeURIComponent).join('/')
}

function inspect(request) {
  const out = { url: request.url, method: request.method }
  for (const k of ['referrer', 'destination', 'mode', 'credentials', 'cache', 'redirect']) {
    try {
      const v = request[k]
      out[k] = typeof v === 'object' && v !== null ? String(v) : v
    } catch (e) {
      out[k] = 'ERR ' + e.message
    }
  }
  const extra = {}
  for (const k of ['webContentsId', 'frame', 'initiator', 'webContents', 'resourceType']) {
    try {
      if (k in request) extra[k] = typeof request[k] === 'object' && request[k] !== null ? String(request[k]) : request[k]
    } catch (e) {
      extra[k] = 'ERR ' + e.message
    }
  }
  let proto = []
  for (let o = Object.getPrototypeOf(request); o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    proto.push(...Object.getOwnPropertyNames(o))
  }
  const headers = {}
  try {
    for (const [k, v] of request.headers.entries()) headers[k] = v
  } catch (e) {
    headers.err = String(e)
  }
  return { ...out, extra, ownKeys: Object.getOwnPropertyNames(request), protoKeys: [...new Set(proto)], headers }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
}

async function handle(request) {
  const info = inspect(request)
  events.push(info)
  let p
  try {
    const raw = toPath(request.url)
    p = fs.existsSync(raw) ? fs.realpathSync(raw) : raw
  } catch (e) {
    info.decision = '400'
    return new Response('bad request', { status: 400 })
  }
  if (!(p === SITE || p.startsWith(SITE + path.sep))) {
    info.decision = '403-outside:' + p
    return new Response('forbidden', { status: 403 })
  }
  if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) {
    info.decision = '404'
    return new Response('not found', { status: 404 })
  }
  const headers = { 'content-type': MIME[path.extname(p)] || 'application/octet-stream' }
  if (path.extname(p) === '.html' && p.includes(path.sep + 'csp' + path.sep)) {
    headers['content-security-policy'] = 'frame-src polo-file:'
  }
  info.decision = headers['content-security-policy'] ? '200+csp' : '200'
  return new Response(fs.readFileSync(p), { status: 200, headers })
}

function writeFixtures(port) {
  fs.rmSync(SITE, { recursive: true, force: true })
  for (const d of ['plain', 'csp', 'sub']) fs.mkdirSync(path.join(SITE, d), { recursive: true })
  const page = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="../style.css"></head><body>
<h1 id="t">title</h1><img id="img" src="../img.svg" width="20" height="20">
<iframe id="f1" src="../sub/frame.html"></iframe>
<iframe id="f2" src="http://127.0.0.1:${port}/remote.html"></iframe>
<iframe id="f3" srcdoc="<p>srcdoc-frame</p>"></iframe>
<a id="lnk" href="../sub/target.html">to target</a>
<a id="lnk2" href="http://127.0.0.1:${port}/remote.html">to remote</a>
<script src="../app.js"></script>
<script>
window.__csp = []; document.addEventListener('securitypolicyviolation', e => window.__csp.push(e.effectiveDirective + ' ' + e.blockedURI));
window.__fetch = {};
const rec = (k, p) => fetch(p).then(r => p.endsWith('.json') ? r.text() : 'status:' + r.status).then(t => { window.__fetch[k] = 'ok:' + t.slice(0, 24) }).catch(e => { window.__fetch[k] = 'err:' + e.message });
rec('data', '../data.json'); rec('secret', '../../secret.txt'); rec('dotdot', '../sub/../data.json');
</script></body></html>`
  for (const d of ['plain', 'csp']) fs.writeFileSync(path.join(SITE, d, 'index.html'), page)
  fs.writeFileSync(path.join(SITE, 'style.css'), 'body{background:#eee}h1{color:rgb(1,2,3)}')
  fs.writeFileSync(path.join(SITE, 'app.js'), 'document.getElementById("t").dataset.js = "ran"')
  fs.writeFileSync(path.join(SITE, 'img.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="red"/></svg>')
  fs.writeFileSync(path.join(SITE, 'data.json'), JSON.stringify({ hello: 'world' }))
  fs.writeFileSync(path.join(SITE, 'sub', 'frame.html'), '<!doctype html><p>frame</p>')
  fs.writeFileSync(path.join(SITE, 'sub', 'target.html'), '<!doctype html><p id="t">target</p>')
  fs.writeFileSync(SECRET, 'secret')
}

const remoteHtml = () => `<!doctype html><html><body>
<script>
window.__r = {};
fetch('polo-file://local${SITE}/data.json').then(r => r.text()).then(t => { window.__r.fetch = 'ok:' + t.slice(0, 24) }).catch(e => { window.__r.fetch = 'err:' + e.message });
</script>
<iframe id="fr" src="polo-file://local${SITE}/sub/frame.html"></iframe>
<a id="lnk" href="polo-file://local${SITE}/sub/target.html">go</a>
</body></html>`

async function withWindow(partition, fn) {
  const win = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  try {
    return await fn(win.webContents)
  } finally {
    win.destroy()
  }
}

const js = (wc, code) => wc.executeJavaScript(code, true)

function watch(wc, tag, nav) {
  wc.on('will-navigate', (event, url) => {
    nav.push({ type: 'will-navigate', url, guard: GUARD })
    log(tag + ' will-navigate', { url, guard: GUARD })
    if (!GUARD) return
    try {
      const parsed = new URL(url)
      if (GUARD === 'filetab') { if (parsed.protocol === 'polo-file:') return } else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return
    } catch {}
    event.preventDefault()
  })
  wc.on('did-navigate', (_e, url) => nav.push({ type: 'did-navigate', url }))
  wc.on('did-fail-load', (e, errorCode, errorDescription, url) => nav.push({ type: 'did-fail-load', errorCode, errorDescription, url }))
  wc.on('will-frame-navigate', (event, details) => log(tag + ' will-frame-navigate', { url: details.url, isMainFrame: details.isMainFrame }))
  wc.on('console-message', (e) => log(tag + ' console', { level: e.level, message: e.message.slice(0, 200) }))
}

async function loadOrFail(wc, url) {
  try {
    await wc.loadURL(url)
    return { ok: true, url: wc.getURL() }
  } catch (e) {
    if (wc.isDestroyed()) return { ok: false, error: String(e.message).slice(0, 160), webContentsDestroyed: true }
    return { ok: false, error: String(e.message).slice(0, 160), url: wc.getURL() }
  }
}

async function main() {
  let hits = 0
  const server = http.createServer((_req, res) => {
    hits += 1
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(remoteHtml())
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  writeFixtures(port)

  const fileSession = session.fromPartition(PARTITION)
  fileSession.protocol.handle('polo-file', handle)
  const wr = []
  let CANCEL_XHR = false
  fileSession.webRequest.onBeforeRequest((details, callback) => {
    wr.push({ url: details.url.replace(SITE, '<SITE>'), keys: Object.keys(details).sort(), webContentsId: details.webContentsId, resourceType: details.resourceType, frameUrl: details.frame ? details.frame.url.replace(SITE, '<SITE>') : null, referrer: details.referrer, initiator: details.initiator })
    callback(CANCEL_XHR && details.resourceType === 'xhr' ? { cancel: true } : {})
  })
  log('setup', { electron: process.versions.electron, chromium: process.versions.chrome, site: SITE, port })

  // T1/T2 — other sessions must see polo-file: as an unknown scheme.
  // Seed the window first: a failed *first* navigation destroys the window, and loadURL on a
  // brand-new window can race the initial empty page (rejects with ERR_FAILED) — so swallow it.
  const seed = async (wc) => {
    for (let i = 0; i < 3; i++) {
      try {
        await wc.loadURL('data:text/html,<body>seed</body>')
        return
      } catch {}
      await sleep(100)
    }
  }
  for (const partition of [undefined, 'probe-other-session']) {
    await withWindow(partition, async (wc) => {
      const nav = []
      watch(wc, 'T1/T2', nav)
      await seed(wc)
      const before = events.length
      const top = await loadOrFail(wc, 'polo-file://local' + SITE + '/data.json')
      await loadOrFail(wc, 'http://127.0.0.1:' + port + '/remote.html')
      await sleep(300)
      const fetchResult = wc.isDestroyed() ? null : await js(wc, 'window.__r && window.__r.fetch')
      log('T1/T2 other-session', {
        partition: partition || 'default',
        topLevelLoad: top,
        crossOriginFetchFromHttp: fetchResult,
        handlerCalls: events.length - before,
        nav,
      })
    })
  }

  // T3 / T4 — the file-tab session: subresources, fetches, child frames, CSP header
  for (const variant of ['plain', 'csp']) {
    await withWindow(PARTITION, async (wc) => {
      const nav = []
      watch(wc, 'T3/T4 ' + variant, nav)
      const before = events.length
      const wrBefore = wr.length
      const hitsBefore = hits
      const loaded = await loadOrFail(wc, 'polo-file://local' + SITE + '/' + variant + '/index.html')
      await sleep(1500)
      const state = await js(wc, `({
        js: document.getElementById('t').dataset.js,
        color: getComputedStyle(document.querySelector('h1')).color,
        img: document.getElementById('img').naturalWidth,
        sameFrame: (() => { try { return document.getElementById('f1').contentDocument.body.textContent } catch (e) { return 'ERR ' + e.message } })(),
        srcdocFrame: (() => { try { return document.getElementById('f3').contentDocument.body.textContent } catch (e) { return 'ERR ' + e.message } })(),
        frames: wc_frames(),
        csp: window.__csp,
        fetch: window.__fetch,
      })`.replace('wc_frames()', 'Array.from(document.querySelectorAll("iframe")).map(f => { try { return f.contentWindow.location.href } catch (e) { return "cross-origin:" + f.src } })'))
      // T11 — can the remote child frame (embedded by the local document) READ polo-file: resources?
      const frames = wc.mainFrame.frames
      const remoteFrame = frames.find((f) => f.url.startsWith('http'))
      let remoteFrameFetch = 'no-http-frame'
      if (remoteFrame) {
        try {
          await sleep(500)
          remoteFrameFetch = 'http-frame=' + remoteFrame.url + ' fetch=' + (await remoteFrame.executeJavaScript('window.__r && window.__r.fetch'))
        } catch (e) {
          remoteFrameFetch = 'ERR ' + e.message
        }
      }
      log('T11 remote-child-frame read', { variant, childFrames: frames.map((f) => f.url.replace(SITE, '<SITE>')), remoteFrameFetch })
      log('T3/T4 file-tab-session', { variant, loaded, state, requests: events.slice(before).map((e) => ({ url: e.url.replace(SITE, '<SITE>'), decision: e.decision, referrer: e.referrer, destination: e.destination, mode: e.mode, extra: e.extra, headers: e.headers })) })
      log('T8 webRequest-layer', { variant, httpServerHits: hits - hitsBefore, entries: wr.slice(wrBefore).map(({ keys, ...rest }) => rest), keysOfFirst: wr[wrBefore] && wr[wrBefore].keys })
      log('T3 request-shape (first request)', (() => { const e = events[before]; return e && { extra: e.extra, ownKeys: e.ownKeys, protoKeys: e.protoKeys, headers: e.headers, referrer: e.referrer, destination: e.destination, mode: e.mode } })())
    })
  }

  // T5 — page-initiated polo-file: link: does will-navigate fire, does the guard block it?
  for (const guard of [false, true]) {
    GUARD = guard
    await withWindow(PARTITION, async (wc) => {
      const nav = []
      watch(wc, 'T5', nav)
      await loadOrFail(wc, 'polo-file://local' + SITE + '/plain/index.html')
      await js(wc, "document.getElementById('lnk').click()")
      await sleep(1200)
      log('T5 in-page link', { guard, finalUrl: wc.getURL().replace(SITE, '<SITE>'), nav: nav.map((n) => ({ ...n, url: n.url.replace(SITE, '<SITE>') })) })
    })
  }

  // T6 — http page in the same session: cross-origin read / embed / top-level navigation
  GUARD = true
  await withWindow(PARTITION, async (wc) => {
    const nav = []
    watch(wc, 'T6', nav)
    const before = events.length
    await loadOrFail(wc, 'http://127.0.0.1:' + port + '/remote.html')
    await sleep(1500)
    const state = await js(wc, `({
      fetch: window.__r.fetch,
      frame: (() => { try { return document.getElementById('fr').contentDocument.body.textContent } catch (e) { return 'unreadable: ' + e.message } })(),
    })`)
    log('T6 http-page-in-session', { state, handlerCalls: events.slice(before).map((e) => e.url.replace(SITE, '<SITE>') + ' ' + e.decision) })
    await js(wc, "location.href = 'polo-file://local" + SITE + "/sub/target.html'")
    await sleep(1200)
    log('T6 top-level navigation from http page', { guard: GUARD, finalUrl: wc.getURL().replace(SITE, '<SITE>'), nav: nav.map((n) => ({ ...n, url: n.url.replace(SITE, '<SITE>') })) })
  })
  GUARD = false

  // T9 — can the webRequest layer cancel a polo-file: fetch (per-webContents rules)?
  CANCEL_XHR = true
  await withWindow(PARTITION, async (wc) => {
    await loadOrFail(wc, 'polo-file://local' + SITE + '/plain/index.html')
    await sleep(1200)
    const st = await js(wc, '({ fetch: window.__fetch, color: getComputedStyle(document.querySelector("h1")).color })')
    log('T9 webRequest-cancel', { cancelXhr: true, state: st })
  })
  CANCEL_XHR = false

  // T10 — proposed file-tab rule (polo-file: only): an http link inside a local document does not
  // navigate the file tab itself
  GUARD = 'filetab'
  await withWindow(PARTITION, async (wc) => {
    const nav = []
    watch(wc, 'T10', nav)
    await loadOrFail(wc, 'polo-file://local' + SITE + '/plain/index.html')
    await js(wc, "document.getElementById('lnk2').click()")
    await sleep(1200)
    log('T10 http link under file-tab rule', { finalUrl: wc.getURL().replace(SITE, '<SITE>'), nav: nav.map((n) => ({ ...n, url: n.url.replace(SITE, '<SITE>') })) })
  })
  GUARD = false

  // T7 — URL shape and normalisation
  for (const tail of ['/plain/../plain/index.html', '/sub%2F..%2Fdata.json', '/site%2F..%2Fsecret.txt']) {
    await withWindow(PARTITION, async (wc) => {
      const before = events.length
      const url = 'polo-file://local' + SITE + tail
      const r = await loadOrFail(wc, url)
      await sleep(300)
      log('T7 url-shape', { requested: url.replace(SITE, '<SITE>'), result: r, handlerSaw: events.slice(before).map((e) => e.url.replace(SITE, '<SITE>') + ' ' + e.decision) })
    })
  }
  await withWindow(PARTITION, async (wc) => {
    const before = events.length
    const r = await loadOrFail(wc, 'polo-file://local' + SITE + '/with%20space/index.html')
    log('T7 url-shape', { requested: '<SITE>/with%20space/index.html (non-existent, percent-encoded space)', result: r, handlerSaw: events.slice(before).map((e) => e.url.replace(SITE, '<SITE>') + ' ' + e.decision) })
  })

  server.close()
  app.exit(0)
}

app.whenReady().then(main).catch((e) => {
  log('FATAL', { error: e.message, stack: String(e.stack).slice(0, 600) })
  app.exit(1)
})
