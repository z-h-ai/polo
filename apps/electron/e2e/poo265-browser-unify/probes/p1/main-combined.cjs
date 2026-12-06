'use strict'
// P1 probe — parking sink for area tabs (POO-265 decision A, "Order of work" P1).
// Compares, on real Electron, the assistant-facing capabilities of a BrowserView that is
//   H  : attached to a hidden BrowserWindow (today's "hidden window" parking), and
//   D0 : detached — not attached to any window, no Emulation override, and
//   D1 : detached — parked with Emulation.setDeviceMetricsOverride(900x700) (decision A's "windowResize").
// Throwaway, not repo code. Run: cd <worktree>/apps/electron && node_modules/.bin/electron <this file>
//
// Per round (20 rounds per configuration): navigation, executeJavaScript, accessibility snapshot
// (CDP Accessibility.getFullAXTree), CDP click + key, raw capturePage (plain and stayHidden/stayAwake),
// annotated screenshot (overlay injected, centre pixel sampled), network-idle, Emulation viewport,
// visibility / rAF / timer activity.
const { app, BrowserWindow, BrowserView, session, nativeImage } = require('electron')
const fs = require('fs')
const http = require('http')
const path = require('path')

const BASE = __dirname
const OUT = path.join(BASE, 'output.log')
fs.writeFileSync(OUT, '')
const log = (tag, obj) => { const line = tag + ' ' + JSON.stringify(obj); fs.appendFileSync(OUT, line + '\n'); console.log(line) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout:' + label)), ms))])
const ROUNDS = Number(process.env.P1_ROUNDS || 20)
const W = 900
const H = 700

app.on('window-all-closed', () => {})
setTimeout(() => { log('WATCHDOG', { note: 'global timeout, exiting' }); app.exit(3) }, 420000)

// ---------------------------------------------------------------- local site
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhGgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#fff}#btn{position:absolute;left:100px;top:100px;width:200px;height:100px;background:#4af}#inp{position:absolute;left:100px;top:250px;width:200px}#box{position:absolute;left:100px;top:320px;width:50px;height:50px;background:#2a2}</style></head>
<body><button id="btn">click</button><input id="inp"><div id="box"></div><img id="img" src="/img.png?d=800" width="20" height="20">
<script src="/js?d=300"></script>
<script>
window.clicks=0;window.keys=[];window.raf=0;window.ticks=0;window.fetched=null;
document.getElementById('btn').addEventListener('click',()=>{window.clicks++});
document.getElementById('inp').addEventListener('keydown',e=>{window.keys.push(e.key)});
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
  catch (e) { return { ok: false, ms: Date.now() - t0, error: String(e && e.message || e).slice(0, 160) } }
}
async function cdpClick(dbg, x, y) {
  for (const type of ['mousePressed', 'mouseReleased']) {
    await dbg.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  }
}
async function cdpKey(dbg, key, code, vk, modifiers = 0, text) {
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }
  await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) })
  await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
}

// ---------------------------------------------------------------- one round
async function runRound(cfg, wc, dbg, i) {
  const r = { cfg: cfg.tag, round: i + 1 }
  // navigation
  const nav = await step('nav', () => wc.loadURL(`${cfg.base}/page.html?r=${cfg.tag}-${i}`))
  r.nav_ok = nav.ok; r.nav_ms = nav.ms; if (!nav.ok) { r.nav_err = nav.error; return r }
  // executeJavaScript
  const ex = await step('exec', () => wc.executeJavaScript('1+1'))
  r.exec_ok = ex.ok && ex.value === 2; r.exec_ms = ex.ms; if (!ex.ok) r.exec_err = ex.error
  // accessibility snapshot
  const ax = await step('ax', () => dbg.sendCommand('Accessibility.getFullAXTree'))
  r.ax_ok = ax.ok && Array.isArray(ax.value && ax.value.nodes) && ax.value.nodes.length > 0
  r.ax_nodes = ax.ok ? ax.value.nodes.length : 0; r.ax_ms = ax.ms; if (!ax.ok) r.ax_err = ax.error
  // click + key via the production paths (browser-cdp.ts: native mouse through sendInputEvent, typing through CDP text keys) and the alternates
  const centre = await step('btnrect', () => wc.executeJavaScript("(()=>{const b=document.getElementById('btn').getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2,document.hasFocus()]})()"))
  r.btnrect = centre.value || null
  await wc.executeJavaScript("document.getElementById('inp').focus()")
  const nativeIn = await step('native_input', async () => {
    wc.sendInputEvent({ type: 'mouseDown', x: Math.round(centre.value[0]), y: Math.round(centre.value[1]), button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: Math.round(centre.value[0]), y: Math.round(centre.value[1]), button: 'left', clickCount: 1 })
    await cdpKey(dbg, 'a', 'KeyA', 65, 0, 'a')
    await sleep(100)
    return wc.executeJavaScript('[window.clicks, window.keys.join(",")]')
  })
  r.native_input = nativeIn.ok ? nativeIn.value : nativeIn.error
  r.native_input_ok = nativeIn.ok && nativeIn.value[0] === 1 && nativeIn.value[1] === 'a'
  const cdpIn = await step('cdp_input', async () => {
    await cdpClick(dbg, centre.value[0], centre.value[1])
    await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', text: 'b' })
    await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', text: 'b' })
    await sleep(100)
    return wc.executeJavaScript('[window.clicks, window.keys.join(",")]')
  })
  r.cdp_input = cdpIn.ok ? cdpIn.value : cdpIn.error
  r.cdp_input_ok = cdpIn.ok && cdpIn.value[0] >= 1 && /b/.test(cdpIn.value[1])
  const keyEv = await step('sendinput_key', async () => {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'C' })
    wc.sendInputEvent({ type: 'char', keyCode: 'c' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'C' })
    await sleep(100)
    return wc.executeJavaScript('window.keys.join(",")')
  })
  r.sendinput_key = keyEv.ok ? keyEv.value : keyEv.error
  // raw captures
  const c1 = await step('cap_plain', () => wc.capturePage())
  r.cap_plain = c1.ok ? { size: pngSize(c1.value), empty: c1.value.isEmpty(), px: centrePixel(c1.value), ms: c1.ms } : { err: c1.error, ms: c1.ms }
  const c2 = await step('cap_hiddenopts', () => wc.capturePage(undefined, { stayHidden: true, stayAwake: true }))
  r.cap_hiddenopts = c2.ok ? { size: pngSize(c2.value), empty: c2.value.isEmpty(), ms: c2.ms } : { err: c2.error, ms: c2.ms }
  // annotated screenshot: inject overlay, capture, sample, remove; retry up to 3 captures and count how many were needed
  const an = await step('annotated', async () => {
    await wc.executeJavaScript("(()=>{const d=document.createElement('div');d.id='__ov';d.style.cssText='position:fixed;inset:0;background:rgb(255,0,0);z-index:2147483647';document.body.appendChild(d)})()")
    let attempts = 0, px = null, size = [0, 0]
    for (let k = 0; k < 3; k++) {
      attempts++
      await sleep(150)
      const img = await wc.capturePage()
      px = centrePixel(img); size = pngSize(img)
      if (Array.isArray(px) && px[0] > 200 && px[1] < 60) break
    }
    await wc.executeJavaScript("document.getElementById('__ov').remove()")
    return { px, size, attempts }
  })
  r.annotated = an.ok ? an.value : { err: an.error }
  r.annotated_ok = an.ok && Array.isArray(an.value.px) && an.value.px[0] > 200 && an.value.px[1] < 60
  // visibility / rAF / timers
  const vis = await step('vis', async () => {
    const a = await wc.executeJavaScript('[document.visibilityState, window.raf, window.ticks]')
    await sleep(500)
    const b = await wc.executeJavaScript('[window.raf, window.ticks]')
    return { state: a[0], raf: b[0] - a[1], ticks: b[1] - a[2] }
  })
  r.vis = vis.ok ? vis.value : { err: vis.error }
  // Emulation viewport (480x320) then restore the configuration's resting override
  const em = await step('emulation', async () => {
    await dbg.sendCommand('Emulation.setDeviceMetricsOverride', { width: 480, height: 320, deviceScaleFactor: 1, mobile: false })
    const inner = await wc.executeJavaScript('[innerWidth, innerHeight]')
    const img = await wc.capturePage()
    await (cfg.restingOverride ? dbg.sendCommand('Emulation.setDeviceMetricsOverride', cfg.restingOverride) : dbg.sendCommand('Emulation.clearDeviceMetricsOverride'))
    return { inner, size: pngSize(img) }
  })
  r.emu = em.ok ? em.value : { err: em.error }
  r.emu_ok = em.ok && em.value.inner[0] === 480 && em.value.inner[1] === 320 && em.value.size[0] === 480 && em.value.size[1] === 320
  // network idle: wait for >= 500 ms with zero in-flight requests (fetch('/slow?d=1200') is still running)
  const n0 = Date.now()
  let idleSince = null, idleMs = null
  while (Date.now() - n0 < 8000) {
    if (cfg.inFlight() === 0) { if (idleSince === null) idleSince = Date.now(); else if (Date.now() - idleSince >= 500) { idleMs = Date.now() - n0; break } }
    else idleSince = null
    await sleep(50)
  }
  r.netidle_ms = idleMs; r.netidle_ok = idleMs !== null
  r.fetched = await wc.executeJavaScript('window.fetched')
  return r
}

// ---------------------------------------------------------------- configurations
async function makeCfg(tag, mode) {
  const ses = session.fromPartition(`p1-${tag}`)
  let inFlight = 0
  ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => { inFlight++; callback({}) })
  ses.webRequest.onCompleted(() => { inFlight-- })
  ses.webRequest.onErrorOccurred(() => { inFlight-- })
  const cfg = { tag, mode, ses, inFlight: () => inFlight }
  if (mode === 'hidden-window') {
    const win = new BrowserWindow({ show: false, width: W, height: H, webPreferences: { session: ses } })
    const view = new BrowserView({ webPreferences: { session: ses } })
    win.addBrowserView(view)
    view.setBounds({ x: 0, y: 0, width: W, height: H })
    cfg.win = win; cfg.view = view
  } else {
    const view = new BrowserView({ webPreferences: { session: ses } })
    cfg.view = view
    if (mode === 'detached+emulation') {
      cfg.restingOverride = { width: W, height: H, deviceScaleFactor: 1, mobile: false }
      view.webContents.debugger.attach('1.3')
      await view.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', cfg.restingOverride)
    }
  }
  cfg.wc = cfg.view.webContents
  if (!cfg.wc.debugger.isAttached()) cfg.wc.debugger.attach('1.3')
  cfg.wc.on('destroyed', () => log('WC_DESTROYED', { tag }))
  return cfg
}

function summarize(rows) {
  const out = {}
  const stat = (vals) => { const v = vals.filter((x) => typeof x === 'number').sort((a, b) => a - b); return v.length ? { n: v.length, med: v[Math.floor(v.length / 2)], min: v[0], max: v[v.length - 1] } : { n: 0 } }
  out.rounds = rows.length
  out.nav_ok = rows.filter((r) => r.nav_ok).length; out.nav_ms = stat(rows.map((r) => r.nav_ms))
  out.exec_ok = rows.filter((r) => r.exec_ok).length; out.exec_ms = stat(rows.map((r) => r.exec_ms))
  out.ax_ok = rows.filter((r) => r.ax_ok).length; out.ax_nodes = stat(rows.map((r) => r.ax_nodes)); out.ax_ms = stat(rows.map((r) => r.ax_ms))
  out.native_input_ok = rows.filter((r) => r.native_input_ok).length
  out.cdp_input_ok = rows.filter((r) => r.cdp_input_ok).length
  out.sendinput_key_ok = rows.filter((r) => /c/.test(String(r.sendinput_key))).length
  out.annotated_attempts = stat(rows.map((r) => r.annotated && r.annotated.attempts))
  out.cap_plain_nonempty = rows.filter((r) => r.cap_plain && r.cap_plain.size && !r.cap_plain.empty && r.cap_plain.size[0] > 0).length
  out.cap_plain_sizes = [...new Set(rows.map((r) => (r.cap_plain && r.cap_plain.size) ? r.cap_plain.size.join('x') : (r.cap_plain && r.cap_plain.err) || '?'))]
  out.cap_hiddenopts_nonempty = rows.filter((r) => r.cap_hiddenopts && r.cap_hiddenopts.size && r.cap_hiddenopts.empty === false && r.cap_hiddenopts.size[0] > 0).length
  out.annotated_ok = rows.filter((r) => r.annotated_ok).length
  out.emu_ok = rows.filter((r) => r.emu_ok).length
  out.netidle_ok = rows.filter((r) => r.netidle_ok).length; out.netidle_ms = stat(rows.map((r) => r.netidle_ms))
  out.vis_states = [...new Set(rows.map((r) => r.vis && r.vis.state))]
  out.raf = stat(rows.map((r) => r.vis && r.vis.raf)); out.ticks = stat(rows.map((r) => r.vis && r.vis.ticks))
  out.fetched = [...new Set(rows.map((r) => r.fetched))]
  out.errors = rows.flatMap((r) => Object.entries(r).filter(([k, v]) => /_err$/.test(k) || (v && v.err)).map(([k, v]) => `${k}=${v.err || v}`)).slice(0, 8)
  return out
}

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  log('START', { electron: process.versions.electron, chrome: process.versions.chrome, rounds: ROUNDS, base })
  const all = {}
  for (const [tag, mode] of [['H', 'hidden-window'], ['D0', 'detached'], ['D1', 'detached+emulation']]) {
    const cfg = await makeCfg(tag, mode)
    cfg.base = base
    try { cfg.view.setBounds({ x: 0, y: 0, width: W, height: H }); log('SETBOUNDS', { tag, ok: true, bounds: cfg.view.getBounds() }) } catch (e) { log('SETBOUNDS', { tag, ok: false, err: e.message }) }
    const rows = []
    for (let i = 0; i < ROUNDS; i++) {
      const r = await runRound(cfg, cfg.wc, cfg.wc.debugger, i)
      rows.push(r)
      log('ROUND', r)
    }
    all[tag] = summarize(rows)
    log('SUMMARY', { tag, ...all[tag] })
    if (cfg.win) cfg.win.destroy()
    cfg.view.webContents.close()
  }
  const sH = all.H, sD0 = all.D0, sD1 = all.D1
  const notWorse = (d, h) => d >= h
  const cmp = (k) => ({ H: sH[k], D0: sD0[k], D1: sD1[k], ok: notWorse(sD1[k], sH[k]) })
  const verdict = {
    rule: 'sink = detached iff D1 is not worse than H on every capability; D0 is informational',
    nav: cmp('nav_ok'), exec: cmp('exec_ok'), ax: cmp('ax_ok'),
    native_input: cmp('native_input_ok'), cdp_input: cmp('cdp_input_ok'), sendinput_key: cmp('sendinput_key_ok'),
    cap_plain_nonempty: cmp('cap_plain_nonempty'), cap_plain_sizes: { H: sH.cap_plain_sizes, D0: sD0.cap_plain_sizes, D1: sD1.cap_plain_sizes },
    annotated: cmp('annotated_ok'), annotated_attempts: { H: sH.annotated_attempts, D0: sD0.annotated_attempts, D1: sD1.annotated_attempts },
    emulation: cmp('emu_ok'), netidle: cmp('netidle_ok'),
    vis_states: { H: sH.vis_states, D0: sD0.vis_states, D1: sD1.vis_states },
    raf_ticks: { H: sH.raf, D0: sD0.raf, D1: sD1.raf }, timer_ticks: { H: sH.ticks, D0: sD0.ticks, D1: sD1.ticks },
    nav_ms: { H: sH.nav_ms, D0: sD0.nav_ms, D1: sD1.nav_ms }, fetched: { H: sH.fetched, D0: sD0.fetched, D1: sD1.fetched },
  }
  verdict.all_ok = ['nav', 'exec', 'ax', 'native_input', 'cdp_input', 'cap_plain_nonempty', 'annotated', 'emulation', 'netidle'].every((k) => verdict[k].ok)
  log('VERDICT', verdict)
  server.close()
  app.exit(0)
}

app.whenReady().then(main).catch((e) => { log('FATAL', { err: e.message }); app.exit(2) })
