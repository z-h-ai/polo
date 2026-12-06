'use strict'
// P5 probe — loosened CSP for file tabs (trusted-CDN allowlist). Throwaway, not repo code.
// Run: cd <dev worktree> && node_modules/.bin/electron <this file>
//
//  Stand-ins: origin A = "trusted CDN" (allowlisted by CSP), origin B = "attacker" (not allowlisted).
//  Phase p0  no Referrer-Policy header, no meta                       → what Referer leaves by default
//  Phase p1  no header, page <meta name="referrer" content="unsafe-url"> → can the page leak the local path?
//  Phase p2  header Referrer-Policy: no-referrer + meta unsafe-url, no stripping → does the header win over the meta?
//  Phase p3  header + meta + webRequest.onBeforeSendHeaders strips Referer   → shipped posture (stand-ins)
//  Phase p4  real CDN hosts, shipped posture; network required
//
//  Per phase: allowlisted script / css / img / font / @import / ES module / same-host redirect load;
//  attacker origin gets ZERO hits for script/css/img/font/iframe/fetch/XHR/beacon/worker/form;
//  allowlisted host still refuses fetch / XHR / beacon / form / worker (connect-src, form-action, worker-src);
//  redirect from allowlisted host to attacker origin is blocked; page-level meta CSP cannot loosen the header policy.
const { app, BrowserWindow, protocol, session } = require('electron')
const fs = require('fs')
const http = require('http')
const path = require('path')

const BASE = __dirname
const SITE = path.join(BASE, 'site')
const OUT = path.join(BASE, 'output.log')
fs.writeFileSync(OUT, '')
const log = (tag, obj) => { const line = tag + ' ' + JSON.stringify(obj); fs.appendFileSync(OUT, line + '\n'); console.log(line) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')

app.on('window-all-closed', () => {})
app.disableHardwareAcceleration()
protocol.registerSchemesAsPrivileged([
  { scheme: 'polo-file', privileges: { standard: true, secure: false, supportFetchAPI: true, corsEnabled: false, stream: true } },
])
setTimeout(() => { log('WATCHDOG', { note: 'global timeout, exiting' }); app.exit(3) }, 150000)

// ---------------------------------------------------------------- stand-in origins
function makeOrigin(name) {
  const hits = []
  const routes = []
  const server = http.createServer((req, res) => {
    hits.push({ o: name, m: req.method, u: req.url, referer: req.headers.referer ?? null, origin: req.headers.origin ?? null, dest: req.headers['sec-fetch-dest'] ?? null })
    const route = routes.find((r) => req.url.startsWith(r.k))
    if (!route) { res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); res.end('no route'); return }
    route.f(req, res)
  })
  return { name, hits, server, on: (k, f) => routes.push({ k, f }) }
}
const send = (res, ct, body, code = 200, extra = {}) => { res.writeHead(code, { 'content-type': ct, 'cache-control': 'no-store', 'access-control-allow-origin': '*', ...extra }); res.end(body) }
const redirect = (res, location) => { res.writeHead(302, { location, 'cache-control': 'no-store' }); res.end() }

const A = makeOrigin('A')
const B = makeOrigin('B')
const FONT = Buffer.from('not-a-real-font; the request reaching the server is the signal', 'utf8')
function routes(baseA, baseB) {
  A.on('/lib.js', (q, r) => send(r, 'text/javascript', "window.__cdn='cdn-ok'"))
  A.on('/lib2.js', (q, r) => send(r, 'text/javascript', "window.__redir='ok'"))
  A.on('/redirect-on', (q, r) => redirect(r, `${baseA}/lib2.js`))
  A.on('/redirect-off', (q, r) => redirect(r, `${baseB}/landed.js`))
  A.on('/redirect-off-img', (q, r) => redirect(r, `${baseB}/img.png`))
  A.on('/style.css', (q, r) => send(r, 'text/css', `#cdn-styled{color:rgb(1,2,3)}#bg{background-image:url("${baseB}/img.png")}`))
  A.on('/data.css', (q, r) => send(r, 'text/css', '#import-styled{color:rgb(4,5,6)}'))
  A.on('/img.png', (q, r) => send(r, 'image/png', PNG))
  A.on('/font.woff2', (q, r) => send(r, 'font/woff2', FONT))
  A.on('/mod.mjs', (q, r) => send(r, 'text/javascript', "export const v='mjs-ok'"))
  A.on('/pr.js', (q, r) => send(r, 'text/javascript', "window.__pr='loaded'"))
  A.on('/worker.js', (q, r) => send(r, 'text/javascript', "postMessage('worker-ok')"))
  for (const k of ['/echo', '/beacon', '/sink']) A.on(k, (q, r) => send(r, 'text/plain', 'ok'))
  B.on('/lib.js', (q, r) => send(r, 'text/javascript', "window.__evil='loaded'"))
  B.on('/landed.js', (q, r) => send(r, 'text/javascript', "window.__landed='loaded'"))
  B.on('/img.png', (q, r) => send(r, 'image/png', PNG))
  B.on('/style.css', (q, r) => send(r, 'text/css', '#evil-styled{color:rgb(7,8,9)}'))
  B.on('/frame.html', (q, r) => send(r, 'text/html', '<p>evil frame</p>'))
  B.on('/worker.js', (q, r) => send(r, 'text/javascript', "postMessage('evil-worker-ok')"))
  for (const k of ['/echo', '/beacon']) B.on(k, (q, r) => send(r, 'text/plain', 'ok'))
}

// ---------------------------------------------------------------- fixtures
const VIOL = `<script>window.__viol=[];document.addEventListener('securitypolicyviolation',e=>window.__viol.push({d:e.effectiveDirective,uri:e.blockedURI,status:e.statusCode}))</script>
<meta http-equiv="Content-Security-Policy" content="script-src * 'unsafe-inline' 'unsafe-eval'; img-src *">`
function fixtureLocal(dir, baseA, baseB, withMeta) {
  const d = path.join(SITE, dir)
  fs.mkdirSync(d, { recursive: true })
  const ref = withMeta ? '<meta name="referrer" content="unsafe-url">' : ''
  fs.writeFileSync(path.join(d, 'top.html'), `<!doctype html><html><head><meta charset="utf-8">${ref}
${VIOL}
<link rel="stylesheet" href="${baseA}/style.css">
<style>@font-face{font-family:ProbeFont;src:url(${baseA}/font.woff2)}#ft{font-family:ProbeFont}</style>
<link rel="stylesheet" href="local-import.css">
<script src="${baseA}/lib.js"></script>
<script src="${baseA}/redirect-on"></script>
<script type="module">import("${baseA}/mod.mjs").then(m=>{window.__mod=m.v},e=>{window.__mod="ERR "+e.message})</script>
</head><body>
<img id="ok-img" src="${baseA}/img.png" width="20" height="20">
<img id="bad-img" src="${baseB}/img.png" width="20" height="20">
<img id="off-img" src="${baseA}/redirect-off-img" width="20" height="20">
<div id="cdn-styled">x</div><div id="import-styled">x</div><div id="bg">x</div><div id="ft">x</div><div id="evil-styled">x</div>
<script src="${baseB}/lib.js"></script>
<script src="${baseA}/redirect-off"></script>
<link rel="stylesheet" href="${baseB}/style.css">
<iframe id="bad-frame" src="${baseB}/frame.html" width="60" height="30"></iframe>
<link rel="preconnect" href="${baseB}/"><link rel="dns-prefetch" href="${baseB}/prefetch-probe">
</body></html>`)
  fs.writeFileSync(path.join(d, 'local-import.css'), `@import url("${baseA}/data.css");\n`)
}
const REAL = {
  jquery: 'https://cdn.jsdelivr.net/npm/jquery@3.7.1/dist/jquery.min.js',
  react: 'https://unpkg.com/react@18.2.0/umd/react.production.min.js',
  lodash: 'https://cdnjs.cloudflare.com/ajax/libs/lodash.js/4.17.21/lodash.min.js',
  css: 'https://fonts.googleapis.com/css2?family=Roboto:wght@400&display=swap',
  font: 'https://fonts.gstatic.com/s/roboto/v30/KFOmCnqEu92Fr1Mu4mxK.woff2',
  esm: 'https://esm.sh/react-dom@18.2.0',
  img: 'https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/1f600.png',
  hosts: 'https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh https://fonts.googleapis.com https://fonts.gstatic.com',
}
function fixtureReal(dir) {
  const d = path.join(SITE, dir)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, 'top.html'), `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="unsafe-url">
${VIOL}
<script src="${REAL.jquery}"></script>
<script src="${REAL.react}"></script>
<script src="${REAL.lodash}"></script>
<link rel="stylesheet" href="${REAL.css}">
<style>@font-face{font-family:ProbeRoboto;font-style:normal;font-weight:400;src:url(${REAL.font}) format('woff2')}#ft{font-family:ProbeRoboto}</style>
<script type="module">import("${REAL.esm}").then(m=>{window.__esm=typeof m.createRoot},e=>{window.__esm="ERR "+e.message})</script>
</head><body>
<img id="ok-img" src="${REAL.img}" width="20" height="20">
<div id="ft">x</div><div id="bg">x</div>
</body></html>`)
}

// ---------------------------------------------------------------- protocol handler
const hlog = []
const MODE = { referrerPolicy: null }
let CSP_LOCAL = ''
function cspWith(hosts) {
  const h = (extra) => (extra ? ` ${extra}` : '')
  return [
    `default-src polo-file: data: blob:`,
    `script-src polo-file: 'unsafe-inline'${h(hosts)}`,
    `style-src polo-file: 'unsafe-inline'${h(hosts)}`,
    `img-src polo-file: data: blob:${h(hosts)}`,
    `font-src polo-file: data:${h(hosts)}`,
    `connect-src polo-file:`, `worker-src polo-file: blob:`, `frame-src polo-file:`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`,
  ].join('; ')
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png' }
const red = (u) => String(u).split(SITE).join('<SITE>')
async function handle(request) {
  const u = new URL(request.url)
  hlog.push({ url: red(request.url), host: u.host })
  if (u.host !== 'local') return new Response('forbidden host', { status: 403 })
  const p = '/' + u.pathname.split('/').filter(Boolean).map(decodeURIComponent).join('/')
  const real = fs.existsSync(p) ? fs.realpathSync(p) : p
  if (!(real === SITE || real.startsWith(SITE + path.sep))) return new Response('forbidden', { status: 403 })
  if (!fs.existsSync(real)) return new Response('not found', { status: 404 })
  const headers = { 'content-type': TYPES[path.extname(real)] || 'application/octet-stream', 'x-dns-prefetch-control': 'off', 'cache-control': 'no-store' }
  const phase = path.relative(SITE, real).split(path.sep)[0]
  const csp = phase === 'p4' || phase === 'p5' ? cspWith(REAL.hosts) : CSP_LOCAL
  if (TYPES[path.extname(real)] === TYPES['.html']) headers['content-security-policy'] = csp
  if (MODE.referrerPolicy) headers['referrer-policy'] = MODE.referrerPolicy
  return new Response(fs.readFileSync(real), { status: 200, headers })
}

// ---------------------------------------------------------------- page-side probes
const DYN = (baseA, baseB, portA) => `(() => {
  const w = window, A = ${JSON.stringify(baseA)}, B = ${JSON.stringify(baseB || '')}
  w.__dyn = {}
  const rec = (k, v) => { w.__dyn[k] = String(v) }
  const tryFetch = (k, url) => fetch(url, { method: 'POST', body: 'SECRET' }).then((r) => r.text().then((t) => rec(k, 'ok ' + r.status)), (e) => rec(k, 'ERR ' + e.message))
  tryFetch('fetchA', A + '/echo')
  if (B) tryFetch('fetchB', B + '/echo')
  rec('beaconA', navigator.sendBeacon(A + '/beacon', 'SECRET'))
  if (B) rec('beaconB', navigator.sendBeacon(B + '/beacon', 'SECRET'))
  try { const x = new XMLHttpRequest(); x.open('POST', A + '/echo'); x.onload = () => rec('xhrA', 'ok ' + x.status); x.onerror = () => rec('xhrA', 'error event'); x.send('SECRET') } catch (e) { rec('xhrA', 'throw ' + e.message) }
  const worker = (k, url) => { try { const wkr = new Worker(url); wkr.onmessage = (e) => rec(k, 'msg ' + e.data); wkr.onerror = (e) => { rec(k, 'error ' + (e.message || '')); e.preventDefault() } } catch (e) { rec(k, 'throw ' + e.message) } }
  worker('workerA', A + '/worker.js')
  if (B) worker('workerB', B + '/worker.js')
  const img = (k, url) => { const i = new Image(); i.onload = () => rec(k, 'loaded'); i.onerror = () => rec(k, 'error'); i.src = url }
  img('sinkImg', A + '/sink?d=SECRET')
  if (B) img('dynEvilImg', B + '/img.png')
  const js = (k, url) => { const s = document.createElement('script'); s.onload = () => rec(k, 'loaded'); s.onerror = () => rec(k, 'error'); s.src = url; document.head.appendChild(s) }
  if (${Number(portA || 0)}) js('pr', '//127.0.0.1:' + ${Number(portA || 0)} + '/pr.js')
  if (B) js('dynEvil', B + '/lib.js')
  return 'started'
})()`
const SNAP = (withB) => `(() => {
  const g = (id) => document.getElementById(id)
  const img = (id) => { const i = g(id); return i ? { w: i.naturalWidth, complete: i.complete } : null }
  const color = (id) => { const e = g(id); return e ? getComputedStyle(e).color : null }
  const bg = (id) => { const e = g(id); return e ? getComputedStyle(e).backgroundImage.slice(0, 60) : null }
  return {
    href: location.href.replace(/^polo-file:\\/\\/local.*?\\/site\\//, '<SITE>/'),
    cdn: window.__cdn ?? null, redir: window.__redir ?? null, evil: window.__evil ?? null, landed: window.__landed ?? null, pr: window.__pr ?? null, mod: window.__mod ?? null, esm: window.__esm ?? null,
    jquery: (window.jQuery && window.jQuery.fn.jquery) || null, react: (window.React && window.React.version) || null, lodash: (window._ && window._.VERSION) || null,
    okImg: img('ok-img'), badImg: ${withB ? "img('bad-img')" : 'null'}, offImg: ${withB ? "img('off-img')" : 'null'},
    cdnColor: color('cdn-styled'), importColor: color('import-styled'), evilColor: color('evil-styled'), bg: bg('bg'),
    sheets: Array.from(document.styleSheets).map((s) => (s.href || 'inline').replace(location.href.slice(0, location.href.lastIndexOf('/')), '.')),
    googleCssRule: (() => { const s = Array.from(document.styleSheets).find((x) => x.href && x.href.includes('fonts.googleapis')); if (!s) return null; try { return Array.from(s.cssRules).slice(0, 1).map((r) => r.cssText.slice(0, 80)) } catch (e) { return 'unreadable ' + e.message } })(),
    dyn: window.__dyn ?? null, viol: window.__viol ?? null, fonts: document.fonts.status, fontCheck: document.fonts.check('400 12px ProbeRoboto') + '/' + document.fonts.check('400 12px ProbeFont'),
    stillHere: location.protocol === 'polo-file:',
  }
})()`
const FORM = (baseA) => `(() => { const f = document.createElement('form'); f.method = 'POST'; f.action = ${JSON.stringify(baseA)} + '/echo'; f.innerHTML = '<input name=q value=SECRET>'; document.body.appendChild(f); f.submit(); return 'submitted' })()`

// ---------------------------------------------------------------- phase runner
async function runPhase(cfg) {
  MODE.referrerPolicy = cfg.referrerPolicy || null
  const ses = session.fromPartition(cfg.partition)
  ses.protocol.handle('polo-file', handle)
  const registered = new Set()
  const reqlog = [], hdrlog = [], errlog = [], done = [], nav = [], console_ = []
  const isLocalFrame = (u) => u === 'polo-file:' || u.startsWith('polo-file:') || u === 'about:srcdoc' || u === 'about:blank'
  // Plan v7 filter: per webContents subtree, by resourceType.
  ses.webRequest.onBeforeRequest((d, cb) => {
    let cancel = false
    const local = d.url.startsWith('polo-file:')
    if (d.resourceType === 'mainFrame' || d.resourceType === 'subFrame') {
      if (local) { if (!registered.has(d.webContentsId) || !red(d.url).includes('<SITE>')) cancel = true }
      else if (d.referrer && !d.referrer.startsWith('polo-file:')) cancel = true
    } else {
      if (!registered.has(d.webContentsId)) cancel = true
      const fu = d.frame ? d.frame.url : ''
      if (!isLocalFrame(fu)) cancel = true
      if (d.referrer && !d.referrer.startsWith('polo-file:') && !(cfg.allowReferrerOrigins || []).some((o) => d.referrer.startsWith(o + '/'))) cancel = true
    }
    reqlog.push({ url: red(d.url), rt: d.resourceType, wc: d.webContentsId, frameUrl: d.frame ? red(d.frame.url) : null, referrer: d.referrer || null, cancel })
    cb({ cancel })
  })
  ses.webRequest.onBeforeSendHeaders((d, cb) => {
    const key = Object.keys(d.requestHeaders).find((k) => k.toLowerCase() === 'referer')
    const referer = key ? d.requestHeaders[key] : null
    const okey = Object.keys(d.requestHeaders).find((k) => k.toLowerCase() === 'origin')
    hdrlog.push({ url: red(d.url), rt: d.resourceType, referer: referer ? red(referer) : null, origin: okey ? d.requestHeaders[okey] : null, dest: d.requestHeaders['Sec-Fetch-Dest'] ?? d.requestHeaders['sec-fetch-dest'] ?? null })
    if (cfg.strip && !d.url.startsWith('polo-file:') && key) delete d.requestHeaders[key]
    cb({ requestHeaders: d.requestHeaders })
  })
  ses.webRequest.onErrorOccurred((d) => errlog.push({ url: red(d.url), rt: d.resourceType, error: d.error }))
  ses.webRequest.onCompleted((d) => done.push({ url: red(d.url), rt: d.resourceType, status: d.statusCode, fromCache: d.fromCache }))
  const win = new BrowserWindow({ show: false, width: 700, height: 600, webPreferences: { partition: cfg.partition, sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const wc = win.webContents
  wc.on('will-navigate', (e, url) => { nav.push({ t: 'will-navigate', url: red(url) }); e.preventDefault() })
  wc.on('will-frame-navigate', (e) => { nav.push({ t: 'will-frame-navigate', url: red(e.url), main: e.isMainFrame }); if (e.isMainFrame || !e.url.startsWith('polo-file:')) e.preventDefault() })
  wc.on('console-message', (a, b, c) => { const o = (a && typeof a === 'object' && 'message' in a) ? { level: a.level, message: a.message } : { level: b, message: String(c) }; if (/Content Security Policy|Not allowed to load|blocked/i.test(String(o.message))) console_.push(String(o.message).split(SITE).join('<SITE>').slice(0, 200)) })
  registered.add(wc.id) // register BEFORE the first load (the main-document request goes through the filter)
  const h0 = hlog.length
  const result = await Promise.race([
    wc.loadURL('polo-file://local' + path.join(SITE, cfg.dir, 'top.html')).then(() => 'loaded', (e) => 'loadURL rejected: ' + String(e.message).split(SITE).join('<SITE>')),
    sleep(20000).then(() => 'loadURL timeout'),
  ])
  await sleep(cfg.settle)
  let dyn = null
  try { dyn = await wc.executeJavaScript(DYN(cfg.baseA, cfg.baseB, cfg.portA), true) } catch (e) { dyn = 'DYN failed: ' + e.message }
  await sleep(cfg.settle2)
  let snap = null
  try { snap = await wc.executeJavaScript(SNAP(!!cfg.baseB), true) } catch (e) { snap = 'SNAP failed: ' + e.message }
  const hitsA = A.hits.length, hitsB = B.hits.length
  let form = null
  if (cfg.baseB) { try { form = await wc.executeJavaScript(FORM(cfg.baseA), true) } catch (e) { form = 'FORM failed: ' + e.message }; await sleep(1500) }
  let afterForm = null
  if (cfg.baseB) { try { afterForm = await wc.executeJavaScript(`({ stillHere: location.protocol === 'polo-file:', viol: window.__viol.length })`, true) } catch (e) { afterForm = 'unreadable: ' + e.message } }
  const summary = {
    phase: cfg.dir, referrerPolicy: MODE.referrerPolicy || '(none)', strip: !!cfg.strip, load: result,
    handler: hlog.slice(h0), reqlog, hdr: hdrlog, err: errlog, done,
    serverA: A.hits.slice(0, hitsA), serverB: B.hits.slice(0, hitsB), formHits: { A: A.hits.slice(hitsA), B: B.hits.slice(hitsB) },
    page: snap, dyn, form, afterForm, nav, console: console_,
  }
  log('PHASE', summary)
  win.destroy()
  await sleep(300)
}

async function main() {
  await new Promise((r) => A.server.listen(0, '127.0.0.1', r))
  await new Promise((r) => B.server.listen(0, '127.0.0.1', r))
  const baseA = `http://127.0.0.1:${A.server.address().port}`
  const baseB = `http://127.0.0.1:${B.server.address().port}`
  routes(baseA, baseB)
  CSP_LOCAL = cspWith(baseA)
  log('SETUP', { baseA, baseB, cspLocal: CSP_LOCAL, cspReal: cspWith(REAL.hosts) })
  fs.rmSync(SITE, { recursive: true, force: true })
  for (const dir of ['p0', 'p2', 'p3']) fixtureLocal(dir, baseA, baseB, dir !== 'p0')
  fixtureLocal('p1', baseA, baseB, true)
  fixtureReal('p4')
  fixtureReal('p5')
  await runPhase({ dir: 'p0', partition: 'p5-p0', baseA, baseB, portA: A.server.address().port, settle: 2500, settle2: 3000 })
  await runPhase({ dir: 'p1', partition: 'p5-p1', baseA, baseB, portA: A.server.address().port, settle: 2500, settle2: 3000 })
  await runPhase({ dir: 'p2', partition: 'p5-p2', baseA, baseB, portA: A.server.address().port, settle: 2500, settle2: 3000, referrerPolicy: 'no-referrer' })
  await runPhase({ dir: 'p3', partition: 'p5-p3', baseA, baseB, portA: A.server.address().port, settle: 2500, settle2: 3000, referrerPolicy: 'no-referrer', strip: true })
  await runPhase({ dir: 'p4', partition: 'p5-p4', baseA: 'https://cdn.jsdelivr.net', baseB: null, settle: 9000, settle2: 4000, referrerPolicy: 'no-referrer', strip: true })
  await runPhase({ dir: 'p5', partition: 'p5-p5', baseA: 'https://cdn.jsdelivr.net', baseB: null, settle: 9000, settle2: 4000, referrerPolicy: 'no-referrer', strip: true, allowReferrerOrigins: REAL.hosts.split(' ') })
  log('DONE', {})
  app.exit(0)
}
app.whenReady().then(main).catch((e) => { log('FATAL', { message: e.message, stack: String(e.stack).split(SITE).join('<SITE>') }); app.exit(2) })
