'use strict'
// P4 probe — trusted-click mechanism for file tabs (review round 5, Major-2). Throwaway, not repo code.
// Run: cd <dev worktree> && node_modules/.bin/electron <this file>
//
//  A  Does the preload run in subframes and srcdoc under sandbox + contextIsolation +
//     nodeIntegrationInSubFrames, without exposing anything to the page's main world?
//  B  Does an isolated-world preventDefault() on a TRUSTED click cancel the anchor navigation?
//  C  Is Enter activation a trusted click? Is a script .click() untrusted?
//  D  Same for links inside a local iframe and inside srcdoc.
//  E  With will-navigate / will-frame-navigate / setWindowOpenHandler as pure DENY: do script
//     .click(), window.open, and meta refresh all end up blocked?
//  F  Middle click (auxclick).
const { app, BrowserWindow, ipcMain, protocol, session } = require('electron')
const fs = require('fs')
const http = require('http')
const path = require('path')

const BASE = __dirname
const SITE = path.join(BASE, 'site')
const PARTITION = 'browser-file-tab'
const CSP = "default-src polo-file: data: blob:; script-src polo-file: 'unsafe-inline'; style-src polo-file: 'unsafe-inline'; img-src polo-file: data: blob:; font-src polo-file: data:; connect-src polo-file:; frame-src polo-file:; object-src 'none'; base-uri 'none'; form-action 'none'"

const OUT = path.join(BASE, 'output.log')
fs.writeFileSync(OUT, '')
const log = (tag, obj) => { const line = tag + ' ' + JSON.stringify(obj); fs.appendFileSync(OUT, line + '\n'); console.log(line) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
app.on('window-all-closed', () => {})
protocol.registerSchemesAsPrivileged([
  { scheme: 'polo-file', privileges: { standard: true, secure: false, supportFetchAPI: true, corsEnabled: false, stream: true } },
])

const PRELOAD = path.join(BASE, 'preload.cjs')
fs.writeFileSync(PRELOAD, `'use strict'
const { ipcRenderer } = require('electron')
const findAnchor = (n) => (n && n.closest ? n.closest('a[href]') : null)
const report = (kind, e, a) => ipcRenderer.send('p4-click', { kind, href: a.href, trusted: e.isTrusted, isMainFrame: process.isMainFrame, frameUrl: location.href })
window.addEventListener('DOMContentLoaded', () => ipcRenderer.send('p4-hello', { isMainFrame: process.isMainFrame, frameUrl: location.href }))
window.addEventListener('click', (e) => { const a = findAnchor(e.target); if (!a) return; if (e.isTrusted) e.preventDefault(); report('click', e, a) }, true)
window.addEventListener('auxclick', (e) => { const a = findAnchor(e.target); if (!a) return; if (e.isTrusted) e.preventDefault(); report('auxclick', e, a) }, true)
`)

const toPath = (u) => '/' + new URL(u).pathname.split('/').filter(Boolean).map(decodeURIComponent).join('/')
async function handle(request) {
  const raw = toPath(request.url)
  const p = fs.existsSync(raw) ? fs.realpathSync(raw) : raw
  if (!(p === SITE || p.startsWith(SITE + path.sep))) return new Response('forbidden', { status: 403 })
  if (!fs.existsSync(p)) return new Response('not found', { status: 404 })
  return new Response(fs.readFileSync(p), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP } })
}

function writeFixtures(port) {
  fs.rmSync(SITE, { recursive: true, force: true })
  fs.mkdirSync(path.join(SITE, 'sub'), { recursive: true })
  const R = `http://127.0.0.1:${port}`
  const links = (prefix) => `<a id="l" href="${prefix}other.html" style="display:block;width:200px;height:30px">local</a><a id="r" href="${R}/remote.html" style="display:block;width:200px;height:30px">remote</a><a id="b" target="_blank" href="${R}/blank.html" style="display:block;width:200px;height:30px">blank</a>`
  fs.writeFileSync(path.join(SITE, 'top.html'), `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${links('')}
<iframe id="f" src="sub/frame.html" style="display:block;width:400px;height:120px;border:0"></iframe>
<iframe id="sd" srcdoc="&lt;body style=&quot;margin:0&quot;&gt;&lt;a id=&quot;s&quot; href=&quot;${R}/remote.html&quot; style=&quot;display:block;width:200px;height:30px&quot;&gt;srcdoc link&lt;/a&gt;&lt;/body&gt;" style="display:block;width:400px;height:60px;border:0"></iframe>
</body></html>`)
  fs.writeFileSync(path.join(SITE, 'sub', 'frame.html'), `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${links('../')}</body></html>`)
  fs.writeFileSync(path.join(SITE, 'other.html'), '<!doctype html><p>other</p>')
  for (const [name, target] of [['refresh-http.html', `${R}/refreshed`], ['refresh-local.html', 'polo-file://local' + SITE + '/other.html']]) {
    fs.writeFileSync(path.join(SITE, name), `<!doctype html><meta http-equiv="refresh" content="0;url=${target}"><p>refreshing</p>`)
  }
}

const js = (wc, code) => wc.executeJavaScript(code, true)

// CDP input: emulated user input is trusted. Coordinates are CSS pixels relative to the widget.
async function cdpClick(wc, x, y, button = 'left') {
  const base = { x: Math.round(x), y: Math.round(y), button, clickCount: 1 }
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...base })
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base })
}
async function cdpEnter(wc) {
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' })
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
}
async function rectOf(frame, sel) {
  return frame.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
}
async function frameOffset(wc) {
  // positions of the child frames' elements inside the top document
  return wc.executeJavaScript(`(() => Array.from(document.querySelectorAll('iframe')).map(f => { const r = f.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, id: f.id } }))()`)
}

async function main() {
  let hits = 0
  const server = http.createServer((_req, res) => { hits += 1; res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>remote</p>') })
  log('step', { n: 1, what: 'server' })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  writeFixtures(server.address().port)
  log('step', { n: 2, what: 'fixtures' })

  const ses = session.fromPartition(PARTITION)
  ses.protocol.handle('polo-file', handle)

  const ipc = []
  ipcMain.on('p4-hello', (e, p) => ipc.push({ kind: 'hello', sender: e.sender.id, frame: e.senderFrame ? e.senderFrame.url.replace(SITE, '<SITE>') : null, ...p }))
  ipcMain.on('p4-click', (e, p) => ipc.push({ kind: 'click', sender: e.sender.id, frame: e.senderFrame ? e.senderFrame.url.replace(SITE, '<SITE>') : null, ...p }))

  const win = new BrowserWindow({
    show: false, width: 600, height: 500,
    webPreferences: { partition: PARTITION, preload: PRELOAD, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: true },
  })
  const wc = win.webContents
  const nav = []
  wc.on('will-navigate', (event, url) => { nav.push({ type: 'will-navigate', url: url.replace(SITE, '<SITE>') }); event.preventDefault() })
  wc.on('will-frame-navigate', (event) => { nav.push({ type: 'will-frame-navigate', url: event.url.replace(SITE, '<SITE>'), initiator: event.initiator ? event.initiator.url.replace(SITE, '<SITE>') : null }); if (!event.url.startsWith('polo-file:')) event.preventDefault() })
  wc.on('did-create-window', () => nav.push({ type: 'did-create-window' }))
  wc.setWindowOpenHandler((details) => { nav.push({ type: 'window-open-handler', url: details.url.replace(SITE, '<SITE>') }); return { action: 'deny' } })
  await wc.loadURL('polo-file://local' + SITE + '/top.html').catch((e) => log('step', { what: 'loadURL rejected', e: String(e.message).slice(0, 120) }))
  // attach the debugger only after a page is committed: a CDP command sent before that never resolves
  wc.debugger.attach('1.3')
  await Promise.race([wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }), sleep(3000)])
  await sleep(1200)
  log('A preload frames', { ipc: ipc.filter((m) => m.kind === 'hello'), mainWorldGlobals: await js(wc, 'Object.keys(window).filter(k => /p4|electron|ipc|require|node/i.test(k))') })
  const frames = wc.mainFrame.frames
  const sub = frames.find((f) => f.url.endsWith('/sub/frame.html'))
  const sd = frames.find((f) => f.url === 'about:srcdoc')
  const offsets = await frameOffset(wc)
  const subRect = offsets.find((o) => o.id === 'f')
  const sdRect = offsets.find((o) => o.id === 'sd')

  // B — trusted click on a top-level local link
  let before = ipc.length
  let navBefore = nav.length
  const top = await rectOf(wc.mainFrame, '#l')
  await cdpClick(wc, top.x, top.y)
  await sleep(500)
  log('B trusted click top-level local link', { ipc: ipc.slice(before), nav: nav.slice(navBefore), url: wc.getURL().replace(SITE, '<SITE>') })

  // C — Enter activation is trusted; script .click() is not
  before = ipc.length; navBefore = nav.length
  await js(wc, "document.getElementById('l').focus()")
  await cdpEnter(wc)
  await sleep(500)
  log('C Enter activation', { ipc: ipc.slice(before), nav: nav.slice(navBefore), url: wc.getURL().replace(SITE, '<SITE>') })
  before = ipc.length; navBefore = nav.length
  await js(wc, "document.getElementById('l').click()")
  await sleep(700)
  log('C script .click()', { ipc: ipc.slice(before), nav: nav.slice(navBefore), url: wc.getURL().replace(SITE, '<SITE>') })

  // D — links inside the local iframe and inside srcdoc (trusted clicks)
  before = ipc.length; navBefore = nav.length
  const subR = await rectOf(sub, '#r')
  await cdpClick(wc, subRect.x + subR.x, subRect.y + subR.y)
  await sleep(500)
  const subL = await rectOf(sub, '#l')
  await cdpClick(wc, subRect.x + subL.x, subRect.y + subL.y)
  await sleep(500)
  const sdR = await rectOf(sd, '#s')
  await cdpClick(wc, sdRect.x + sdR.x, sdRect.y + sdR.y)
  await sleep(500)
  log('D trusted clicks in iframe + srcdoc', { ipc: ipc.slice(before), nav: nav.slice(navBefore), childFrames: wc.mainFrame.frames.map((f) => f.url.replace(SITE, '<SITE>')), subStillThere: sub.url.replace(SITE, '<SITE>') })

  // E — pure-deny handlers: target=_blank script click, window.open, meta refresh
  before = ipc.length; navBefore = nav.length
  await js(wc, "document.getElementById('b').click()")
  await sleep(500)
  await js(wc, "window.open('http://127.0.0.1:" + server.address().port + "/?d=leak', '_blank')")
  await sleep(500)
  log('E script target=_blank click + window.open', { ipc: ipc.slice(before), nav: nav.slice(navBefore), httpHits: hits })
  before = ipc.length; navBefore = nav.length
  const bTop = await rectOf(wc.mainFrame, '#b')
  await cdpClick(wc, bTop.x, bTop.y)
  await sleep(500)
  log('E trusted click on target=_blank', { ipc: ipc.slice(before), nav: nav.slice(navBefore) })
  for (const name of ['refresh-http.html', 'refresh-local.html']) {
    const n0 = nav.length
    try { await wc.loadURL('polo-file://local' + SITE + '/' + name) } catch (e) { nav.push({ type: 'loadURL-rejected', message: String(e.message).slice(0, 80) }) }
    await sleep(1200)
    log('E meta refresh ' + name, { nav: nav.slice(n0), url: wc.getURL().replace(SITE, '<SITE>') })
  }
  await wc.loadURL('polo-file://local' + SITE + '/top.html')
  await sleep(800)

  // F — middle click
  before = ipc.length; navBefore = nav.length
  const top2 = await rectOf(wc.mainFrame, '#l')
  await cdpClick(wc, top2.x, top2.y, 'middle')
  await sleep(500)
  log('F middle click', { ipc: ipc.slice(before), nav: nav.slice(navBefore), url: wc.getURL().replace(SITE, '<SITE>') })

  server.close()
  app.exit(0)
}

app.whenReady().then(main).catch((e) => {
  log('FATAL', { error: String(e && e.message !== undefined ? e.message : e), stack: String(e && e.stack).slice(0, 700) })
  app.exit(1)
})
