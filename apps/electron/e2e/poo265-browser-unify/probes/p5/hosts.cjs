'use strict'
// P5 addendum — runtime evidence for the 5 allowlist hosts the main probe did not load:
//   cdn.tailwindcss.com, code.jquery.com, ajax.googleapis.com, cdn.plot.ly, code.iconify.design
// Also answers two review-r7 questions by experiment:
//   - does the Tailwind Play CDN work under the file-tab CSP (no 'unsafe-eval')?
//   - does the Iconify web component render icons when connect-src is locked (its API host is not allowlisted)?
// Run: cd <dev worktree> && node_modules/.bin/electron <this file>   (needs network)
const { app, BrowserWindow, protocol, session } = require('electron')
const fs = require('fs')
const path = require('path')

const BASE = __dirname
const SITE = path.join(BASE, 'site-hosts')
const OUT = path.join(BASE, 'output-hosts.log')
fs.writeFileSync(OUT, '')
const log = (tag, obj) => { const line = tag + ' ' + JSON.stringify(obj); fs.appendFileSync(OUT, line + '\n'); console.log(line) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
app.on('window-all-closed', () => {})
app.disableHardwareAcceleration()
protocol.registerSchemesAsPrivileged([
  { scheme: 'polo-file', privileges: { standard: true, secure: false, supportFetchAPI: true, corsEnabled: false, stream: true } },
])
setTimeout(() => { log('WATCHDOG', {}); app.exit(3) }, 120000)

const HOSTS = 'https://cdn.jsdelivr.net https://esm.run https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh https://fonts.googleapis.com https://fonts.gstatic.com https://cdn.tailwindcss.com https://code.jquery.com https://ajax.googleapis.com https://cdn.plot.ly https://code.iconify.design'
const CSP = [
  `default-src polo-file: data: blob:`,
  `script-src polo-file: 'unsafe-inline' ${HOSTS}`,
  `style-src polo-file: 'unsafe-inline' ${HOSTS}`,
  `img-src polo-file: data: blob: ${HOSTS}`,
  `font-src polo-file: data: ${HOSTS}`,
  `connect-src polo-file:`, `worker-src polo-file: blob:`, `frame-src polo-file:`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`,
].join('; ')
const VIOL = `<script>window.__viol=[];document.addEventListener('securitypolicyviolation',e=>window.__viol.push({d:e.effectiveDirective,uri:e.blockedURI}))</script>`
const CASES = {
  tailwind: `<script src="https://cdn.tailwindcss.com"></script><div id="tw" class="text-red-500 p-4">x</div><span id="state">state</span>`,
  jquery: `<script src="https://code.jquery.com/jquery-3.7.1.min.js"></script>`,
  googleapi: `<script src="https://ajax.googleapis.com/ajax/libs/jquery/3.7.1/jquery.min.js"></script>`,
  plotly: `<script src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script><div id="plot" style="width:200px;height:120px"></div>`,
  iconify: `<script src="https://code.iconify.design/iconify-icon/2.1.0/iconify-icon.min.js"></script><iconify-icon id="ic" icon="mdi:home"></iconify-icon>`,
}
const SNAPS = {
  tailwind: `({ hasTailwind: typeof window.tailwind !== 'undefined', color: getComputedStyle(document.getElementById('tw')).color, padding: getComputedStyle(document.getElementById('tw')).padding, twStateClass: document.getElementById('state').className })`,
  jquery: `({ jquery: (window.jQuery && window.jQuery.fn.jquery) || null })`,
  googleapi: `({ jquery: (window.jQuery && window.jQuery.fn.jquery) || null })`,
  plotly: `({ plotly: typeof window.Plotly, plotted: (() => { try { window.Plotly.newPlot('plot', [{ x: [1, 2, 3], y: [1, 3, 2] }], { autosize: false, width: 200, height: 120 }); return 'newPlot called' } catch (e) { return 'ERR ' + e.message } })() })`,
  iconify: `({ defined: !!customElements.get('iconify-icon'), svgInShadow: (() => { const el = document.getElementById('ic'); const r = el && el.shadowRoot; return r ? r.querySelectorAll('svg').length : 'no-shadow-root' })(), html: (document.getElementById('ic') && document.getElementById('ic').outerHTML || '').slice(0, 120) })`,
}

async function handle(request) {
  const u = new URL(request.url)
  if (u.host !== 'local') return new Response('forbidden host', { status: 403 })
  const p = '/' + u.pathname.split('/').filter(Boolean).map(decodeURIComponent).join('/')
  const real = fs.existsSync(p) ? fs.realpathSync(p) : p
  if (!(real === SITE || real.startsWith(SITE + path.sep)) || !fs.existsSync(real)) return new Response('not found', { status: 404 })
  return new Response(fs.readFileSync(real), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CSP, 'referrer-policy': 'no-referrer', 'x-dns-prefetch-control': 'off' } })
}

async function runCase(name, body) {
  const dir = path.join(SITE, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'top.html'), `<!doctype html><html><head><meta charset="utf-8">${VIOL}</head><body>${body}</body></html>`)
  const ses = session.fromPartition(`p5-hosts-${name}`)
  ses.protocol.handle('polo-file', handle)
  const done = [], err = []
  ses.webRequest.onCompleted((d) => { if (!d.url.startsWith('polo-file:')) done.push({ rt: d.resourceType, status: d.statusCode, url: d.url.slice(0, 90) }) })
  ses.webRequest.onErrorOccurred((d) => { if (!d.url.startsWith('polo-file:')) err.push({ rt: d.resourceType, error: d.error, url: d.url.slice(0, 90) }) })
  const win = new BrowserWindow({ show: false, width: 600, height: 400, webPreferences: { partition: `p5-hosts-${name}`, sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const wc = win.webContents
  wc.on('console-message', (a, b, c) => { const m = (a && typeof a === 'object' && 'message' in a) ? a.message : String(c); if (/error|violat|refus|unsafe-eval|CSP/i.test(String(m))) log('CONSOLE', { case: name, message: String(m).slice(0, 220) }) })
  const load = await Promise.race([wc.loadURL('polo-file://local' + path.join(dir, 'top.html')).then(() => 'loaded', (e) => 'rejected ' + e.message), sleep(20000).then(() => 'timeout')])
  await sleep(8000)
  let snap = null
  try { snap = await wc.executeJavaScript(SNAPS[name], true) } catch (e) { snap = 'SNAP failed: ' + e.message }
  await sleep(2500)
  let extra = null
  try { extra = await wc.executeJavaScript(`({ viol: window.__viol, plotSvg: document.querySelectorAll('#plot svg').length, icSvg: document.getElementById('ic') && document.getElementById('ic').shadowRoot ? document.getElementById('ic').shadowRoot.querySelectorAll('svg').length : null, twColorNow: document.getElementById('tw') ? getComputedStyle(document.getElementById('tw')).color : null })`, true) } catch (e) { extra = 'unreadable: ' + e.message }
  log('CASE', { case: name, load, snap, extra, done, err })
  win.destroy()
  await sleep(300)
}

async function main() {
  fs.rmSync(SITE, { recursive: true, force: true })
  for (const name of Object.keys(CASES)) await runCase(name, CASES[name])
  log('DONE', {})
  app.exit(0)
}
app.whenReady().then(main).catch((e) => { log('FATAL', { message: e.message, stack: String(e.stack) }); app.exit(2) })
