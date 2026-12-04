'use strict'
// P2 (real keys) — same questions as shortcut.cjs, but ⌘W arrives as a real macOS key event (osascript/System Events,
// driven by os-driver.mjs) so the NSMenu key-equivalent path that role:'close' lives on is actually exercised.
// Run: node os-driver.mjs & node_modules/.bin/electron shortcut-os.cjs
const { app, BrowserWindow, BrowserView, Menu, webContents } = require('electron')
const fs = require('fs')
const http = require('http')
const path = require('path')

const OUT = path.join(__dirname, 'output-os.log')
fs.writeFileSync(OUT, '')
const log = (tag, obj) => { const line = tag + ' ' + JSON.stringify(obj); fs.appendFileSync(OUT, line + '\n'); console.log(line) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const REPEAT = Number(process.env.P2_REPEAT || 5)
const READY = path.join(__dirname, 'os-ready.flag')
const SENT = path.join(__dirname, 'os-sent.flag')
const DONE = path.join(__dirname, 'os-done.flag')
for (const f of [READY, SENT, DONE]) if (fs.existsSync(f)) fs.unlinkSync(f)

app.on('window-all-closed', () => {})
setTimeout(() => { log('WATCHDOG', {}); fs.writeFileSync(DONE, '1'); app.exit(3) }, 180000)

const HOST = `<!doctype html><html><head><meta charset="utf-8"></head><body>host<input id="inp" style="width:300px"><div id="keys"></div>
<webview id="wv" src="/guest.html" style="width:400px;height:120px"></webview>
<script>window.hostKeys=[];document.addEventListener('keydown',e=>{window.hostKeys.push(e.key)});</script></body></html>`
const GUEST = `<!doctype html><html><head><meta charset="utf-8"></head><body>guest<input id="inp" style="width:200px"><script>document.addEventListener('keydown',e=>{window.guestKeys=(window.guestKeys||[]).concat(e.key)})</script></body></html>`
const CARRIER = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">carrier<webview id="wv" src="/guest.html?from=carrier" style="width:380px;height:100px"></webview></body></html>`
const VIEW = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">view<input id="inp" style="width:200px"><script>document.addEventListener('keydown',e=>{window.viewKeys=(window.viewKeys||[]).concat(e.key)})</script></body></html>`

let server, base, menuClicks = 0
function setMenu(mode) {
  const closeItem = mode === 'role' ? { role: 'close' } : { label: 'Close', accelerator: 'CmdOrCtrl+W', registerAccelerator: false, click: () => { menuClicks++ } }
  Menu.setApplicationMenu(Menu.buildFromTemplate([...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []), { label: 'File', submenu: [closeItem] }]))
}
function trackWindow(win) { const t = { closeRequested: 0 }; win.on('close', (e) => { t.closeRequested++; e.preventDefault() }); return t }
function spy(wc, prevent) {
  const s = { n: 0, payload: null }
  wc.on('before-input-event', (event, input) => { s.n++; if (!s.payload) s.payload = { ...input }; if (prevent && input.type === 'keyDown' && input.meta && input.key.toLowerCase() === 'w') event.preventDefault() })
  return s
}
async function realCmdW() {
  fs.writeFileSync(READY, '1')
  const t0 = Date.now()
  while (!fs.existsSync(SENT)) { if (Date.now() - t0 > 15000) return { err: 'driver timeout' }; await sleep(20) }
  const r = JSON.parse(fs.readFileSync(SENT, 'utf8')); fs.unlinkSync(SENT)
  await sleep(300)
  return r
}
const guests = () => webContents.getAllWebContents().filter((c) => c.getType() === 'webview' && !c.isDestroyed())

async function main() {
  await new Promise((r) => { server = http.createServer((req, res) => {
    const u = req.url.split('?')[0]
    const page = u === '/host.html' ? HOST : u === '/guest.html' ? GUEST : u === '/carrier.html' ? CARRIER : u === '/view.html' ? VIEW : null
    if (!page) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(page)
  }).listen(0, '127.0.0.1', r) })
  base = `http://127.0.0.1:${server.address().port}`
  log('START', { electron: process.versions.electron, platform: process.platform, repeat: REPEAT })
  const newHost = async () => {
    const win = new BrowserWindow({ show: true, x: 80, y: 100, width: 640, height: 420, webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false } })
    const t = trackWindow(win)
    await win.loadURL(`${base}/host.html`)
    win.focus(); app.focus({ steal: true }); await sleep(250)
    return { win, t, wc: win.webContents }
  }

  // host webContents: role:'close' and an explicit click item; without and with preventDefault; DOM focus in input / tab-like element
  for (const mode of ['role', 'click']) {
    setMenu(mode)
    const r = { phase: `host-${mode}`, driverErr: 0, closedWithoutPrevent: 0, domKeydownWithoutPrevent: [], closedWithPrevent_input: 0, domKeydownWithPrevent_input: [], closedWithPrevent_tab: 0, menuClicksWithout: 0, menuClicksWith: 0, payload: null }
    for (let i = 0; i < REPEAT; i++) {
      const { win, t, wc } = await newHost()
      menuClicks = 0
      await wc.executeJavaScript("(()=>{const e=document.createElement('div');e.id='tab';e.tabIndex=0;e.textContent='tab';document.body.prepend(e)})()")
      await wc.executeJavaScript("document.getElementById('inp').focus()")
      const k0 = await realCmdW(); if (k0.err) r.driverErr++
      r.closedWithoutPrevent += t.closeRequested; r.menuClicksWithout += menuClicks; t.closeRequested = 0; menuClicks = 0
      r.domKeydownWithoutPrevent.push(await wc.executeJavaScript('window.hostKeys.join("")'))
      const s = spy(wc, true); if (!r.payload) r.payload = null
      await wc.executeJavaScript("window.hostKeys=[]; document.getElementById('inp').focus()")
      const k1 = await realCmdW(); if (k1.err) r.driverErr++
      r.closedWithPrevent_input += t.closeRequested; r.menuClicksWith += menuClicks
      r.domKeydownWithPrevent_input.push(await wc.executeJavaScript('window.hostKeys.join("")'))
      await wc.executeJavaScript("window.hostKeys=[]; document.getElementById('tab').focus()")
      const k2 = await realCmdW(); if (k2.err) r.driverErr++
      r.closedWithPrevent_tab += t.closeRequested; r.menuClicksWith += menuClicks
      r.payload = s.payload
      win.destroy()
    }
    log('RESULT', r)
  }

  setMenu('role')
  // BrowserView attached to the main window
  {
    const r = { phase: 'browserview', driverErr: 0, closedWithoutPrevent: 0, closedWithPrevent: 0, hostBefore: 0, viewBefore: 0, domKeydownWithPrevent: [] }
    for (let i = 0; i < REPEAT; i++) {
      const { win, t, wc } = await newHost()
      const view = new BrowserView({ webPreferences: { contextIsolation: true, nodeIntegration: false } })
      win.addBrowserView(view); view.setBounds({ x: 0, y: 200, width: 640, height: 220 })
      await view.webContents.loadURL(`${base}/view.html`)
      const hostSpy = spy(wc, false)
      win.focus(); app.focus({ steal: true }); view.webContents.focus()
      await view.webContents.executeJavaScript("document.getElementById('inp').focus()")
      const k0 = await realCmdW(); if (k0.err) r.driverErr++
      r.closedWithoutPrevent += t.closeRequested; t.closeRequested = 0
      const s = spy(view.webContents, true)
      win.focus(); view.webContents.focus(); await view.webContents.executeJavaScript("window.viewKeys=[]; document.getElementById('inp').focus()")
      const k1 = await realCmdW(); if (k1.err) r.driverErr++
      r.closedWithPrevent += t.closeRequested; r.hostBefore = hostSpy.n; r.viewBefore = s.n
      r.domKeydownWithPrevent.push(await view.webContents.executeJavaScript('(window.viewKeys||[]).join("")'))
      win.destroy()
    }
    log('RESULT', r)
  }
  // <webview> guest in the host page
  {
    const r = { phase: 'webview-guest', driverErr: 0, closedWithoutPrevent: 0, closedWithPrevent: 0, hostBefore: 0, guestBefore: 0, domKeydownWithPrevent: [] }
    for (let i = 0; i < REPEAT; i++) {
      const { win, t, wc } = await newHost()
      await sleep(300)
      const g = guests().find((c) => !c.getURL().includes('from=carrier'))
      if (!g) { r.domKeydownWithPrevent.push('no-guest'); win.destroy(); continue }
      const hostSpy = spy(wc, false)
      win.focus(); app.focus({ steal: true }); g.focus()
      await g.executeJavaScript("document.getElementById('inp').focus()")
      const k0 = await realCmdW(); if (k0.err) r.driverErr++
      r.closedWithoutPrevent += t.closeRequested; t.closeRequested = 0
      const s = spy(g, true)
      win.focus(); g.focus(); await g.executeJavaScript("window.guestKeys=[]; document.getElementById('inp').focus()")
      const k1 = await realCmdW(); if (k1.err) r.driverErr++
      r.closedWithPrevent += t.closeRequested; r.hostBefore = hostSpy.n; r.guestBefore = s.n
      r.domKeydownWithPrevent.push(await g.executeJavaScript('(window.guestKeys||[]).join("")'))
      win.destroy()
    }
    log('RESULT', r)
  }
  // canvas carrier: BrowserView hosting a page with a <webview>; guest inside it
  {
    const r = { phase: 'canvas-carrier-guest', driverErr: 0, closedWithoutPrevent: 0, closedWithPrevent: 0, hostBefore: 0, guestBefore: 0, domKeydownWithPrevent: [] }
    for (let i = 0; i < REPEAT; i++) {
      const { win, t, wc } = await newHost()
      const carrier = new BrowserView({ webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false } })
      win.addBrowserView(carrier); carrier.setBounds({ x: 0, y: 200, width: 640, height: 220 })
      await carrier.webContents.loadURL(`${base}/carrier.html`)
      await sleep(400)
      const g = guests().find((c) => c.getURL().includes('from=carrier'))
      if (!g) { r.domKeydownWithPrevent.push('no-nested-guest(' + guests().length + ')'); win.destroy(); continue }
      const hostSpy = spy(wc, false)
      win.focus(); app.focus({ steal: true }); carrier.webContents.focus(); g.focus()
      await g.executeJavaScript("document.getElementById('inp').focus()")
      const k0 = await realCmdW(); if (k0.err) r.driverErr++
      r.closedWithoutPrevent += t.closeRequested; t.closeRequested = 0
      const s = spy(g, true)
      win.focus(); carrier.webContents.focus(); g.focus(); await g.executeJavaScript("window.guestKeys=[]; document.getElementById('inp').focus()")
      const k1 = await realCmdW(); if (k1.err) r.driverErr++
      r.closedWithPrevent += t.closeRequested; r.hostBefore = hostSpy.n; r.guestBefore = s.n
      r.domKeydownWithPrevent.push(await g.executeJavaScript('(window.guestKeys||[]).join("")'))
      win.destroy()
    }
    log('RESULT', r)
  }
  // independent window
  {
    const r = { phase: 'independent-window', driverErr: 0, closedWithoutPrevent: 0, closedWithPrevent: 0, mainClosedToo: 0 }
    for (let i = 0; i < REPEAT; i++) {
      const { win, t } = await newHost()
      const pop = new BrowserWindow({ show: true, x: 760, y: 100, width: 480, height: 320, webPreferences: { contextIsolation: true, nodeIntegration: false } })
      const pt = trackWindow(pop)
      await pop.loadURL(`${base}/view.html`)
      pop.focus(); app.focus({ steal: true })
      await pop.webContents.executeJavaScript("document.getElementById('inp').focus()")
      const k0 = await realCmdW(); if (k0.err) r.driverErr++
      r.closedWithoutPrevent += pt.closeRequested; pt.closeRequested = 0
      spy(pop.webContents, true)
      pop.focus(); await pop.webContents.executeJavaScript("document.getElementById('inp').focus()")
      const k1 = await realCmdW(); if (k1.err) r.driverErr++
      r.closedWithPrevent += pt.closeRequested; r.mainClosedToo = t.closeRequested
      pop.destroy(); win.destroy()
    }
    log('RESULT', r)
  }
  Menu.setApplicationMenu(null)
  server.close()
  fs.writeFileSync(DONE, '1')
  app.exit(0)
}

app.whenReady().then(main).catch((e) => { log('FATAL', { err: e.message, stack: String(e.stack).slice(0, 500) }); fs.writeFileSync(DONE, '1'); app.exit(2) })
