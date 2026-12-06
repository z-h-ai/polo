'use strict'
// P1 probe — parking sink for area tabs (POO-265 decision A / "Order of work" P1). One configuration per process.
// Throwaway, not repo code. (main-combined.cjs is the first, single-process version; it SIGSEGVed at the D1 setup.)
// Run:  cd <worktree>/apps/electron && P1_CFG=<H|V|O|Hfe|D0|D1|D1s> node_modules/.bin/electron <this file>   (then: node summarize.cjs)
//
//   V   control: window shown on screen, view attached
//   H   hidden window (show:false), view attached                      — today's "hidden window" parking
//   Hfe hidden window + CDP Emulation.setFocusEmulationEnabled(true)   — does focus emulation let input through?
//   O   window shown off-screen (showInactive at x/y = -20000)        — a "visible" window nobody sees
//   D0  detached BrowserView (not attached to any window), no override
//   D1  detached + Emulation.setDeviceMetricsOverride(900x700) set after the first load — decision A's "windowResize" idea
//   D1s detached + override set immediately on a never-navigated view (isolates the SIGSEGV seen in the combined run)
//
// Per round (default 20): navigation, executeJavaScript, accessibility snapshot, input through the production paths
// (native mouse via sendInputEvent, typing via CDP text keys; then the same after wc.focus() plus sendInputEvent keys and
// CDP mouse), raw capturePage with retries, plain capturePage, CDP Page.captureScreenshot, annotated screenshot (overlay
// painted?), Emulation viewport, visibility / rAF / timers, network-idle.
const { app, BrowserWindow, BrowserView, session, nativeImage } = require('electron')
const fs = require('fs')
const http = require('http')
const path = require('path')

const TAG = process.env.P1_CFG || 'H'
const BASE = __dirname
const OUT = path.join(BASE, `output-${TAG}.log`)
fs.writeFileSync(OUT, '')
const log = (tag, obj) => { const line = tag + ' ' + JSON.stringify(obj); fs.appendFileSync(OUT, line + '\n'); console.log(line) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout:' + label)), ms))])
const ROUNDS = Number(process.env.P1_ROUNDS || 20)
const W = 900
const HGT = 700

app.on('window-all-closed', () => {})
setTimeout(() => { log('WATCHDOG', { note: 'global timeout, exiting' }); app.exit(3) }, 240000)

// ---------------------------------------------------------------- local site
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhGgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#fff}#btn{position:absolute;left:100px;top:100px;width:200px;height:100px;background:#4af}#inp{position:absolute;left:100px;top:250px;width:200px}</style></head>
<body><button id="btn">click</button><input id="inp"><img id="img" src="/img.png?d=800" width="20" height="20">
<script src="/js?d=300"></script>
<script>
window.clicks=0;window.keys=[];window.raf=0;window.ticks=0;window.fetched=null;
document.getElementById('btn').addEventListener('click',()=>{window.clicks++});
document.getElementById('btn').addEventListener('mousedown',()=>{window.mdown=(window.mdown||0)+1});
document.getElementById('inp').addEventListener('keydown',e=>{window.keys.push(e.key)});
document.addEventListener('keydown',e=>{window.dkeys=(window.dkeys||[]).concat(e.key)});
(function raf(){window.raf++;requestAnimationFrame(raf)})();
setInterval(()=>{window.ticks++},100);
setTimeout(()=>{fetch('/slow?d=1200').then(r=>r.text()).then(t=>{window.fetched=t})},0);
</script></body></html>`
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0]
  const q = new URLSearchParams(req.url.split('?')[1] || '')
  const d = Number(q.get('d') || 0)
  const send = (ct, body, code = 200) => { res.writeHead(code, { 'content-type': ct, 'cache-control': 'no-store' }); res.end(body) }
  if (u === '/page.html') return send('text/html; charset=utf-8', PAGE)
  if (u === '/img.png') return setTimeout(() => send('image/png', PNG), d)
  if (u === '/js') return setTimeout(() => send('text/javascript', "window.__js='ok'"), d)
  if (u === '/slow') return setTimeout(() => send('text/plain', 'slow-ok'), d)
  send('text/plain', 'no route', 404)
})

// ---------------------------------------------------------------- helpers
function pngSize(img) { try { const s = img.getSize(); return [s.width, s.height] } catch { return [0, 0] } }
function centrePixel(img) {
  try {
    const { width, height } = img.getSize()
    if (!width || !height) return null
    const bmp = img.toBitmap()
    const i = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4
    return [bmp[i + 2], bmp[i + 1], bmp[i]]
  } catch (e) { return 'err:' + e.message }
}
async function step(name, fn) {
  const t0 = Date.now()
  try { const value = await withTimeout(Promise.resolve().then(fn), 10000, name); return { ok: true, ms: Date.now() - t0, value } }
  catch (e) { return { ok: false, ms: Date.now() - t0, error: String(e && e.message || e).slice(0, 140) } }
}
async function cdpClick(dbg, x, y) {
  for (const type of ['mousePressed', 'mouseReleased']) {
    await dbg.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  }
}
const nativeClick = (wc, x, y) => {
  wc.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 })
}
const cdpType = async (dbg, ch) => {
  await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', text: ch })
  await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', text: ch })
}
const snapshot = (wc) => wc.executeJavaScript('[window.clicks, window.mdown||0, window.keys.join(""), window.dkeys ? window.dkeys.join("") : ""]')
const delta = (a, b) => ({ clicks: b[0] - a[0], mdown: b[1] - a[1], keys: b[2].slice(a[2].length), dkeys: b[3].slice(a[3].length) })

// ---------------------------------------------------------------- one round
async function runRound(cfg, wc, dbg, i) {
  const r = { cfg: TAG, round: i + 1 }
  const nav = await step('nav', () => wc.loadURL(`${cfg.base}/page.html?r=${TAG}-${i}`))
  r.nav_ok = nav.ok; r.nav_ms = nav.ms; if (!nav.ok) { r.nav_err = nav.error; return r }
  if (cfg.postFirstLoad) { await cfg.postFirstLoad(); cfg.postFirstLoad = null }
  const ex = await step('exec', () => wc.executeJavaScript('1+1'))
  r.exec_ok = ex.ok && ex.value === 2; r.exec_ms = ex.ms
  const ax = await step('ax', () => dbg.sendCommand('Accessibility.getFullAXTree'))
  r.ax_ok = ax.ok && Array.isArray(ax.value && ax.value.nodes) && ax.value.nodes.length > 0; r.ax_nodes = ax.ok ? ax.value.nodes.length : 0
  const centre = await step('btnrect', () => wc.executeJavaScript("(()=>{const b=document.getElementById('btn').getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2,document.hasFocus()]})()"))
  r.hasFocus = centre.value ? centre.value[2] : null
  if (!centre.ok) { r.err = 'btnrect ' + centre.error; return r }
  await wc.executeJavaScript("document.getElementById('inp').focus()")
  // input 1: production paths as-is
  const s0 = await snapshot(wc)
  const i1 = await step('in_prod', async () => { nativeClick(wc, centre.value[0], centre.value[1]); await cdpType(dbg, 'a'); await sleep(150); return snapshot(wc) })
  r.in_prod = i1.ok ? delta(s0, i1.value) : { err: i1.error }
  r.in_prod_ok = i1.ok && r.in_prod.clicks === 1 && r.in_prod.keys === 'a'
  // input 2: wc.focus() first, then native mouse + sendInputEvent keys + CDP mouse + CDP text
  const i2 = await step('in_focus', async () => {
    wc.focus()
    nativeClick(wc, centre.value[0], centre.value[1])
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'C' }); wc.sendInputEvent({ type: 'char', keyCode: 'c' }); wc.sendInputEvent({ type: 'keyUp', keyCode: 'C' })
    await cdpClick(dbg, centre.value[0], centre.value[1])
    await cdpType(dbg, 'b')
    await sleep(150)
    return snapshot(wc)
  })
  r.in_focus = i2.ok ? delta(s0, i2.value) : { err: i2.error }
  r.in_focus_ok = i2.ok && r.in_focus.clicks >= 2 && /c/.test(r.in_focus.keys)
  // raw capturePage with up to 3 attempts (production: SCREENSHOT_HIDDEN_CAPTURE_ATTEMPTS = 3)
  const cap = await step('cap', async () => {
    let attempts = 0, size = [0, 0], lastErr = null
    for (; attempts < 3;) {
      attempts++
      try { const img = await wc.capturePage(undefined, { stayHidden: true, stayAwake: true }); size = pngSize(img); if (!img.isEmpty()) break } catch (e) { lastErr = e.message }
      await sleep(100)
    }
    return { attempts, size, err: lastErr }
  })
  r.cap = cap.ok ? cap.value : { err: cap.error }
  r.cap_ok = cap.ok && cap.value.size[0] > 0
  const capPlain = await step('cap_plain', async () => { const img = await wc.capturePage(); return pngSize(img) })
  r.cap_plain = capPlain.ok ? capPlain.value : capPlain.error
  // CDP Page.captureScreenshot
  const shot = await step('cdp_shot', async () => {
    const res = await dbg.sendCommand('Page.captureScreenshot', { format: 'png' })
    const img = nativeImage.createFromBuffer(Buffer.from(res.data, 'base64'))
    return pngSize(img)
  })
  r.cdp_shot = shot.ok ? shot.value : shot.error
  // annotated screenshot: overlay injected, captures until painted (max 3), then removed
  const an = await step('annotated', async () => {
    await wc.executeJavaScript("(()=>{const d=document.createElement('div');d.id='__ov';d.style.cssText='position:fixed;inset:0;background:rgb(255,0,0);z-index:2147483647';document.body.appendChild(d)})()")
    let attempts = 0, px = null
    for (; attempts < 3;) {
      attempts++
      await sleep(150)
      const img = await wc.capturePage(undefined, { stayHidden: true, stayAwake: true })
      px = centrePixel(img)
      if (Array.isArray(px) && px[0] > 200 && px[1] < 60) break
    }
    await wc.executeJavaScript("document.getElementById('__ov').remove()")
    return { px, attempts }
  })
  r.annotated = an.ok ? an.value : { err: an.error }
  r.annotated_ok = an.ok && Array.isArray(an.value.px) && an.value.px[0] > 200 && an.value.px[1] < 60
  const vis = await step('vis', async () => {
    const a = await wc.executeJavaScript('[document.visibilityState, window.raf, window.ticks]')
    await sleep(500)
    const b = await wc.executeJavaScript('[window.raf, window.ticks]')
    return { state: a[0], raf: b[0] - a[1], ticks: b[1] - a[2] }
  })
  r.vis = vis.ok ? vis.value : { err: vis.error }
  const em = await step('emulation', async () => {
    await dbg.sendCommand('Emulation.setDeviceMetricsOverride', { width: 480, height: 320, deviceScaleFactor: 1, mobile: false })
    await sleep(100)
    const inner = await wc.executeJavaScript('[innerWidth, innerHeight, devicePixelRatio]')
    const img = await wc.capturePage(undefined, { stayHidden: true, stayAwake: true })
    await (cfg.restingOverride ? dbg.sendCommand('Emulation.setDeviceMetricsOverride', cfg.restingOverride) : dbg.sendCommand('Emulation.clearDeviceMetricsOverride'))
    return { inner, size: pngSize(img) }
  })
  r.emu = em.ok ? em.value : { err: em.error }
  r.emu_ok = em.ok && em.value.inner[0] === 480 && em.value.inner[1] === 320 && Math.round(em.value.size[0] / em.value.inner[2]) === 480
  const n0 = Date.now()
  let idleSince = null, idleMs = null
  while (Date.now() - n0 < 8000) {
    if (cfg.inFlight() === 0) { if (idleSince === null) idleSince = Date.now(); else if (Date.now() - idleSince >= 500) { idleMs = Date.now() - n0; break } } else idleSince = null
    await sleep(50)
  }
  r.netidle_ms = idleMs; r.netidle_ok = idleMs !== null
  r.fetched = await wc.executeJavaScript('window.fetched')
  return r
}

// ---------------------------------------------------------------- configurations
const CFGS = {
  V: { desc: 'window shown on screen (control)' },
  H: { desc: 'hidden window, view attached' },
  Hfe: { desc: 'hidden window + Emulation.setFocusEmulationEnabled', focusEmulation: true },
  O: { desc: 'window shown off-screen (showInactive, -20000,-20000)' },
  D0: { desc: 'detached BrowserView, no override' },
  D1: { desc: 'detached + Emulation 900x700 after first load', overrideAfterFirstLoad: true },
  D1s: { desc: 'detached + Emulation 900x700 immediately (never navigated)', overrideImmediate: true },
}

async function setup(cfg) {
  const ses = session.fromPartition(`p1-${TAG}-${Date.now()}`)
  let inFlight = 0
  ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => { inFlight++; callback({}) })
  ses.webRequest.onCompleted(() => { inFlight-- })
  ses.webRequest.onErrorOccurred(() => { inFlight-- })
  cfg.inFlight = () => inFlight
  const detached = TAG.startsWith('D')
  const winOpts = { width: W, height: HGT, webPreferences: { session: ses } }
  if (TAG === 'O') Object.assign(winOpts, { x: -20000, y: -20000, show: false })
  if (TAG === 'V') Object.assign(winOpts, { show: true, x: 60, y: 90 })
  if (TAG === 'H' || TAG === 'Hfe') Object.assign(winOpts, { show: false })
  if (!detached) {
    cfg.win = new BrowserWindow(winOpts)
    cfg.view = new BrowserView({ webPreferences: { session: ses } })
    cfg.win.addBrowserView(cfg.view)
    cfg.view.setBounds({ x: 0, y: 0, width: W, height: HGT })
    if (TAG === 'O') cfg.win.showInactive()
  } else {
    cfg.view = new BrowserView({ webPreferences: { session: ses } })
    try { cfg.view.setBounds({ x: 0, y: 0, width: W, height: HGT }) } catch (e) { log('SETBOUNDS_ERR', { err: e.message }) }
    log('DETACHED_BOUNDS', { bounds: cfg.view.getBounds() })
  }
  cfg.wc = cfg.view.webContents
  const dbg = cfg.wc.debugger
  dbg.attach('1.3')
  if (cfg.focusEmulation) await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  cfg.restingOverride = { width: W, height: HGT, deviceScaleFactor: 1, mobile: false }
  if (cfg.overrideImmediate) await dbg.sendCommand('Emulation.setDeviceMetricsOverride', cfg.restingOverride)
  if (cfg.overrideAfterFirstLoad) cfg.postFirstLoad = () => dbg.sendCommand('Emulation.setDeviceMetricsOverride', cfg.restingOverride)
  cfg.wc.on('render-process-gone', (_e, d) => log('RENDER_GONE', { reason: d.reason, code: d.exitCode }))
}

function summarize(rows) {
  const out = { cfg: TAG, rounds: rows.length }
  const stat = (vals) => { const v = vals.filter((x) => typeof x === 'number').sort((a, b) => a - b); return v.length ? { n: v.length, med: v[Math.floor(v.length / 2)], min: v[0], max: v[v.length - 1] } : { n: 0 } }
  const count = (f) => rows.filter(f).length
  out.nav_ok = count((r) => r.nav_ok); out.nav_ms = stat(rows.map((r) => r.nav_ms))
  out.exec_ok = count((r) => r.exec_ok); out.ax_ok = count((r) => r.ax_ok)
  out.in_prod_ok = count((r) => r.in_prod_ok); out.in_focus_ok = count((r) => r.in_focus_ok)
  out.in_prod_detail = [...new Set(rows.map((r) => JSON.stringify(r.in_prod)))]
  out.in_focus_detail = [...new Set(rows.map((r) => JSON.stringify(r.in_focus)))]
  out.cap_ok = count((r) => r.cap_ok); out.cap_attempts = stat(rows.map((r) => r.cap && r.cap.attempts)); out.cap_sizes = [...new Set(rows.map((r) => r.cap && r.cap.size && r.cap.size.join('x')))]
  out.cap_plain = [...new Set(rows.map((r) => Array.isArray(r.cap_plain) ? r.cap_plain.join('x') : String(r.cap_plain)))]
  out.cdp_shot = [...new Set(rows.map((r) => Array.isArray(r.cdp_shot) ? r.cdp_shot.join('x') : String(r.cdp_shot)))]
  out.annotated_ok = count((r) => r.annotated_ok); out.annotated_attempts = stat(rows.map((r) => r.annotated && r.annotated.attempts))
  out.emu_ok = count((r) => r.emu_ok); out.emu_detail = [...new Set(rows.map((r) => JSON.stringify(r.emu)))]
  out.netidle_ok = count((r) => r.netidle_ok); out.netidle_ms = stat(rows.map((r) => r.netidle_ms))
  out.vis_states = [...new Set(rows.map((r) => r.vis && r.vis.state))]; out.hasFocus = [...new Set(rows.map((r) => r.hasFocus))]
  out.raf = stat(rows.map((r) => r.vis && r.vis.raf)); out.ticks = stat(rows.map((r) => r.vis && r.vis.ticks))
  out.fetched = [...new Set(rows.map((r) => r.fetched))]
  return out
}

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const cfg = Object.assign({ tag: TAG }, CFGS[TAG])
  if (!cfg.desc) throw new Error('unknown P1_CFG ' + TAG)
  cfg.base = `http://127.0.0.1:${server.address().port}`
  log('START', { cfg: TAG, desc: cfg.desc, electron: process.versions.electron, chrome: process.versions.chrome, rounds: ROUNDS })
  await setup(cfg)
  const rows = []
  for (let i = 0; i < ROUNDS; i++) {
    const r = await runRound(cfg, cfg.wc, cfg.wc.debugger, i)
    rows.push(r)
    log('ROUND', r)
  }
  log('SUMMARY', summarize(rows))
  server.close()
  app.exit(0)
}

app.whenReady().then(main).catch((e) => { log('FATAL', { err: e.message, stack: String(e.stack).slice(0, 400) }); app.exit(2) })
