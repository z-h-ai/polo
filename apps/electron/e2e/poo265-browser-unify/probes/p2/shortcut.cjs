'use strict'
// P2 probe — shortcut mechanism for the browser area (POO-265 decision J / "Order of work" P2). Real Electron, throwaway.
// Run: cd <worktree>/apps/electron && node_modules/.bin/electron <this file>
//
// Questions (decision J + the P2 decision table):
//   c1  host window webContents gets before-input-event while DOM focus sits in an input / tab strip element
//   c2  preventDefault() in before-input-event suppresses the menu's role:'close' (⌘W) — and an explicit click item
//   c3  the same holds inside a BrowserView (pageView) attached to the main window
//   c4  ⌘W inside a <webview> guest and inside a canvas carrier (BrowserView hosting a page with a <webview>) can be swallowed
// Also recorded: the exact `input` payload shape, whether keyDown-only prevention is enough, whether the host sees keys typed
// inside a view/guest, and a separate (independent) window.
const { app, BrowserWindow, BrowserView, Menu, webContents } = require('electron')
const fs = require('fs')
const http = require('http')
const path = require('path')

const OUT = path.join(__dirname, 'output.log')
fs.writeFileSync(OUT, '')
const log = (tag, obj) => { const line = tag + ' ' + JSON.stringify(obj); fs.appendFileSync(OUT, line + '\n'); console.log(line) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const REPEAT = Number(process.env.P2_REPEAT || 5)

app.on('window-all-closed', () => {})
setTimeout(() => { log('WATCHDOG', {}); app.exit(3) }, 150000)

const HOST = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:14px sans-serif}#tabs{padding:6px;background:#eee}#tabs span{display:inline-block;padding:2px 10px;margin-right:4px;background:#ccc}</style></head>
<body><div id="tabs" tabindex="-1"><span id="tab1" tabindex="0">tab 1</span><span id="tab2" tabindex="0">tab 2</span></div>
<input id="inp" style="margin:10px;width:300px"><div id="keys"></div>
<webview id="wv" src="/guest.html" style="width:400px;height:120px;margin:10px;border:1px solid #999"></webview>
<script>window.hostKeys=[];document.addEventListener('keydown',e=>{window.hostKeys.push(e.key)});window.evts=[];</script></body></html>`
const GUEST = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:13px sans-serif}</style></head>
<body>guest<input id="inp" style="width:200px"><script>document.addEventListener('keydown',e=>{window.guestKeys=(window.guestKeys||[]).concat(e.key)})</script></body></html>`
const CARRIER = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">carrier<webview id="wv" src="/guest.html?from=carrier" style="width:380px;height:100px"></webview></body></html>`
const VIEW = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">view<input id="inp" style="width:200px"><script>document.addEventListener('keydown',e=>{window.viewKeys=(window.viewKeys||[]).concat(e.key)})</script></body></html>`

let server, base
let menuClicks = 0

function setMenu(mode) {
  const closeItem = mode === 'role' ? { role: 'close' } : { label: 'Close', accelerator: 'CmdOrCtrl+W', registerAccelerator: false, click: () => { menuClicks++ } }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [closeItem] },
  ]))
}
function cmdW(wc) {
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'W', code: 'KeyW', modifiers: ['meta'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'W', code: 'KeyW', modifiers: ['meta'] })
}
function trackWindow(win) {
  const t = { closeRequested: 0 }
  win.on('close', (e) => { t.closeRequested++; e.preventDefault() })
  return t
}
function spy(wc, prevent) {
  const s = { n: 0, inputs: [], host: 0 }
  wc.on('before-input-event', (event, input) => {
    s.n++
    if (s.inputs.length < 2) s.inputs.push({ ...input })
    if (prevent && input.type === 'keyDown' && input.meta && input.key.toLowerCase() === 'w') event.preventDefault()
  })
  return s
}
async function settled(fn) { fn(); await sleep(250) }

async function main() {
  await new Promise((r) => { server = http.createServer((req, res) => {
    const u = req.url.split('?')[0]
    const page = u === '/host.html' ? HOST : u === '/guest.html' ? GUEST : u === '/carrier.html' ? CARRIER : u === '/view.html' ? VIEW : null
    if (!page) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(page)
  }).listen(0, '127.0.0.1', r) })
  base = `http://127.0.0.1:${server.address().port}`
  log('START', { electron: process.versions.electron, chrome: process.versions.chrome, platform: process.platform, repeat: REPEAT })

  const newHost = async () => {
    const win = new BrowserWindow({ show: true, x: 80, y: 100, width: 640, height: 420, webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false } })
    const t = trackWindow(win)
    await win.loadURL(`${base}/host.html`)
    win.focus(); app.focus({ steal: true })
    await sleep(200)
    return { win, t, wc: win.webContents }
  }
  const guests = () => webContents.getAllWebContents().filter((c) => c.getType() === 'webview' && !c.isDestroyed())

  // ---- c1/c2: host webContents ---------------------------------------------------------------
  for (const mode of ['role', 'click']) {
    setMenu(mode)
    const r = { phase: `host-${mode}`, closedWithoutPrevent: 0, closedWithPrevent_domFocusInput: 0, closedWithPrevent_domFocusTab: 0, beforeSeen: 0, hostKeysAfterPrevent: [], payload: null, menuClicksWithoutPrevent: 0, menuClicksWithPrevent: 0 }
    for (let i = 0; i < REPEAT; i++) {
      const { win, t, wc } = await newHost()
      menuClicks = 0
      await settled(() => cmdW(wc))                                   // no listener at all
      r.closedWithoutPrevent += t.closeRequested; r.menuClicksWithoutPrevent += menuClicks; t.closeRequested = 0; menuClicks = 0
      const s = spy(wc, true)
      await wc.executeJavaScript("document.getElementById('inp').focus()")
      await settled(() => cmdW(wc))
      r.closedWithPrevent_domFocusInput += t.closeRequested; r.menuClicksWithPrevent += menuClicks
      r.hostKeysAfterPrevent.push(await wc.executeJavaScript('window.hostKeys.join("")'))
      if (!r.payload) r.payload = s.inputs
      await wc.executeJavaScript("document.getElementById('tab1').focus(); window.hostKeys=[]")
      await settled(() => cmdW(wc))
      r.closedWithPrevent_domFocusTab += t.closeRequested
      r.beforeSeen = s.n
      win.destroy()
    }
    log('RESULT', r)
  }

  // ---- c3: BrowserView attached to the main window -----------------------------------------------
  setMenu('role')
  {
    const r = { phase: 'browserview', closedWithoutPrevent: 0, closedWithPrevent: 0, hostBeforeInputs: 0, viewBeforeInputs: 0, viewKeys: [] }
    for (let i = 0; i < REPEAT; i++) {
      const { win, t, wc } = await newHost()
      const view = new BrowserView({ webPreferences: { session: session_from(win), contextIsolation: true, nodeIntegration: false } })
      win.addBrowserView(view); view.setBounds({ x: 0, y: 200, width: 640, height: 220 })
      await view.webContents.loadURL(`${base}/view.html`)
      const hostSpy = spy(wc, false)
      win.focus(); app.focus({ steal: true }); view.webContents.focus()
      await view.webContents.executeJavaScript("document.getElementById('inp').focus()")
      await settled(() => cmdW(view.webContents))
      r.closedWithoutPrevent += t.closeRequested; t.closeRequested = 0
      const s = spy(view.webContents, true)
      win.focus(); view.webContents.focus(); await view.webContents.executeJavaScript("document.getElementById('inp').focus()")
      await settled(() => cmdW(view.webContents))
      r.closedWithPrevent += t.closeRequested
      r.hostBeforeInputs = hostSpy.n; r.viewBeforeInputs = s.n
      r.viewKeys.push(await view.webContents.executeJavaScript('(window.viewKeys||[]).join("")'))
      win.destroy()
    }
    log('RESULT', r)
  }

  // ---- c4a: <webview> guest embedded in the host page -------------------------------------------
  setMenu('role')
  {
    const r = { phase: 'webview-guest', closedWithoutPrevent: 0, closedWithPrevent: 0, hostBeforeInputs: 0, guestBeforeInputs: 0, guestKeys: [] }
    for (let i = 0; i < REPEAT; i++) {
      const { win, t, wc } = await newHost()
      await settled(() => {})
      const g = guests()[0]
      if (!g) { r.guestKeys.push('no-guest'); win.destroy(); continue }
      const hostSpy = spy(wc, false)
      win.focus(); app.focus({ steal: true }); g.focus()
      await g.executeJavaScript("document.getElementById('inp').focus()")
      await settled(() => cmdW(g))
      r.closedWithoutPrevent += t.closeRequested; t.closeRequested = 0
      const s = spy(g, true)
      win.focus(); g.focus(); await g.executeJavaScript("document.getElementById('inp').focus()")
      await settled(() => cmdW(g))
      r.closedWithPrevent += t.closeRequested
      r.hostBeforeInputs = hostSpy.n; r.guestBeforeInputs = s.n
      r.guestKeys.push(await g.executeJavaScript('(window.guestKeys||[]).join("")'))
      win.destroy()
    }
    log('RESULT', r)
  }

  // ---- c4b: canvas carrier = BrowserView hosting a page with a <webview>; guest inside it ------------
  setMenu('role')
  {
    const r = { phase: 'canvas-carrier-guest', closedWithoutPrevent: 0, closedWithPrevent: 0, hostBeforeInputs: 0, guestBeforeInputs: 0, guestKeys: [] }
    for (let i = 0; i < REPEAT; i++) {
      const { win, t, wc } = await newHost()
      const carrier = new BrowserView({ webPreferences: { session: session_from(win), webviewTag: true, contextIsolation: true, nodeIntegration: false } })
      win.addBrowserView(carrier); carrier.setBounds({ x: 0, y: 200, width: 640, height: 220 })
      await carrier.webContents.loadURL(`${base}/carrier.html`)
      await sleep(300)
      const g = guests().find((c) => c.getURL().includes('from=carrier'))
      if (!g) { r.guestKeys.push('no-nested-guest(' + guests().length + ')'); win.destroy(); continue }
      const hostSpy = spy(wc, false)
      win.focus(); app.focus({ steal: true }); carrier.webContents.focus(); g.focus()
      await g.executeJavaScript("document.getElementById('inp').focus()")
      await settled(() => cmdW(g))
      r.closedWithoutPrevent += t.closeRequested; t.closeRequested = 0
      const s = spy(g, true)
      win.focus(); carrier.webContents.focus(); g.focus(); await g.executeJavaScript("document.getElementById('inp').focus()")
      await settled(() => cmdW(g))
      r.closedWithPrevent += t.closeRequested
      r.hostBeforeInputs = hostSpy.n; r.guestBeforeInputs = s.n
      r.guestKeys.push(await g.executeJavaScript('(window.guestKeys||[]).join("")'))
      win.destroy()
    }
    log('RESULT', r)
  }

  // ---- independent window (U6): its own webContents, ⌘W must not close it -------------------------
  setMenu('role')
  {
    const r = { phase: 'independent-window', closedWithoutPrevent: 0, closedWithPrevent: 0, hostClosedToo: 0 }
    for (let i = 0; i < REPEAT; i++) {
      const { win, t } = await newHost()
      const pop = new BrowserWindow({ show: true, x: 760, y: 100, width: 480, height: 320, webPreferences: { contextIsolation: true, nodeIntegration: false } })
      const pt = trackWindow(pop)
      await pop.loadURL(`${base}/view.html`)
      pop.focus(); app.focus({ steal: true })
      await pop.webContents.executeJavaScript("document.getElementById('inp').focus()")
      await settled(() => cmdW(pop.webContents))
      r.closedWithoutPrevent += pt.closeRequested; pt.closeRequested = 0
      const s = spy(pop.webContents, true)
      pop.focus(); await pop.webContents.executeJavaScript("document.getElementById('inp').focus()")
      await settled(() => cmdW(pop.webContents))
      r.closedWithPrevent += pt.closeRequested; r.hostClosedToo = t.closeRequested
      pop.destroy(); win.destroy()
    }
    log('RESULT', r)
  }

  // ---- c0: does CDP Input.dispatchKeyEvent reach the DOM at all? (P1 saw zero delivery, even in a shown window) ------
  setMenu('role')
  {
    const { win, wc } = await newHost()
    const dbg = wc.debugger; dbg.attach('1.3')
    const r = { phase: 'cdp-keys', variants: {} }
    const read = async () => wc.executeJavaScript("[document.getElementById('inp').value, window.evts.join(' ')]")
    const reset = async () => wc.executeJavaScript("(()=>{const i=document.getElementById('inp');i.value='';i.focus();window.evts=[];i.onkeydown=e=>window.evts.push('down:'+e.key);i.onkeypress=e=>window.evts.push('press:'+e.key);i.oninput=()=>window.evts.push('input')})()")
    const V = {
      a_keyDown_text: () => dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', text: 'a' }).then(() => dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', text: 'a' })),
      b_keyDown_full: () => dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66, nativeVirtualKeyCode: 11, text: 'b', unmodifiedText: 'b' }).then(() => dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66, nativeVirtualKeyCode: 11 })),
      c_raw_plus_char: () => dbg.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, nativeVirtualKeyCode: 8 }).then(() => dbg.sendCommand('Input.dispatchKeyEvent', { type: 'char', text: 'c' })).then(() => dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, nativeVirtualKeyCode: 8 })),
      d_insertText: () => dbg.sendCommand('Input.insertText', { text: 'd' }),
      e_sendInputEvent: () => { wc.sendInputEvent({ type: 'keyDown', keyCode: 'E' }); wc.sendInputEvent({ type: 'char', keyCode: 'e' }); wc.sendInputEvent({ type: 'keyUp', keyCode: 'E' }) },
    }
    for (const [name, fn] of Object.entries(V)) {
      win.focus(); await reset(); await sleep(50)
      try { await fn(); await sleep(200); r.variants[name] = await read() } catch (e) { r.variants[name] = 'err:' + e.message }
    }
    r.hasFocus = await wc.executeJavaScript('document.hasFocus()')
    log('RESULT', r)
    win.destroy()
  }

  Menu.setApplicationMenu(null)
  server.close()
  app.exit(0)
}

function session_from(win) { return win.webContents.session }

app.whenReady().then(main).catch((e) => { log('FATAL', { err: e.message, stack: String(e.stack).slice(0, 500) }); app.exit(2) })
