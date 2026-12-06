'use strict'
// P5 addendum — how do protocol-relative ("//host/path") URLs resolve inside a polo-file: document, and
// does the handler see them (host check) or are they stopped earlier? Throwaway, not repo code.
// Run: cd <dev worktree> && node_modules/.bin/electron <this file>
const { app, BrowserWindow, protocol, session } = require('electron')
const fs = require('fs')
const http = require('http')
const path = require('path')

const BASE = __dirname
const SITE = path.join(BASE, 'site-relative')
const OUT = path.join(BASE, 'output-relative.log')
fs.writeFileSync(OUT, '')
const log = (tag, obj) => { const line = tag + ' ' + JSON.stringify(obj); fs.appendFileSync(OUT, line + '\n'); console.log(line) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
app.on('window-all-closed', () => {})
app.disableHardwareAcceleration()
protocol.registerSchemesAsPrivileged([
  { scheme: 'polo-file', privileges: { standard: true, secure: false, supportFetchAPI: true, corsEnabled: false, stream: true } },
])
setTimeout(() => { log('WATCHDOG', {}); app.exit(3) }, 60000)

const hlog = []
async function handle(request) {
  const u = new URL(request.url)
  hlog.push({ url: request.url.split(SITE).join('<SITE>'), host: u.host })
  if (u.host !== 'local') return new Response('forbidden host', { status: 403 })
  const p = '/' + u.pathname.split('/').filter(Boolean).map(decodeURIComponent).join('/')
  if (!fs.existsSync(p)) return new Response('not found', { status: 404 })
  const ct = p.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8'
  return new Response(fs.readFileSync(p), { status: 200, headers: { 'content-type': ct, 'cache-control': 'no-store' } })
}

async function run(label, partition, meta) {
  fs.rmSync(SITE, { recursive: true, force: true })
  fs.mkdirSync(SITE, { recursive: true })
  fs.writeFileSync(path.join(SITE, 'lib.js'), "window.__localLib='local-lib-ok'")
  const ses = session.fromPartition(partition)
  ses.protocol.handle('polo-file', handle)
  const reqlog = []
  ses.webRequest.onBeforeRequest((d, cb) => { reqlog.push({ url: d.url.split(SITE).join('<SITE>'), rt: d.resourceType }); cb({ cancel: false }) })
  const html = `<!doctype html><html><head><meta charset="utf-8">${meta ? '<meta http-equiv="Content-Security-Policy" content="script-src * \'unsafe-inline\' \'unsafe-eval\'">' : ''}
<script>window.__viol=[];document.addEventListener('securitypolicyviolation',e=>window.__viol.push({d:e.effectiveDirective,uri:e.blockedURI,target:e.target&&e.target.tagName}))</script>
</head><body></body></html>`
  fs.writeFileSync(path.join(SITE, 'top.html'), html)
  const win = new BrowserWindow({ show: false, width: 500, height: 400, webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const wc = win.webContents
  await wc.loadURL('polo-file://local' + path.join(SITE, 'top.html'))
  const res = await wc.executeJavaScript(`(() => {
    const out = { resolvedRel: new URL('//127.0.0.1:52674/pr.js', location.href).href.split(${JSON.stringify(SITE)}).join('<SITE>'), resolvedLocalRel: new URL('lib.js', location.href).href.split(${JSON.stringify(SITE)}).join('<SITE>') }
    const load = (k, src) => { const s = document.createElement('script'); s.onload = () => { window.__r[k] = 'loaded' }; s.onerror = (e) => { window.__r[k] = 'error' }; s.src = src; out[k + 'Src'] = s.src; document.head.appendChild(s) }
    window.__r = {}
    load('rel', '//127.0.0.1:52674/pr.js')
    load('absOtherHost', 'polo-file://127.0.0.1:52674/pr.js')
    load('absLocal', 'polo-file://local${SITE}/lib.js')
    load('relLocal', 'lib.js')
    const im = new Image(); im.onload = () => { window.__r.img = 'loaded' }; im.onerror = () => { window.__r.img = 'error' }; im.src = '//127.0.0.1:52674/img.png'; out.imgSrc = im.src
    return out
  })()`, true)
  await sleep(2000)
  const after = await wc.executeJavaScript(`({ r: window.__r, viol: window.__viol, lib: window.__localLib ?? null })`, true)
  log('CASE', { label, meta, ...res, ...after, handler: hlog.slice(), reqlog })
  win.destroy()
  await sleep(200)
}

async function main() {
  await run('without-meta-csp', 'p5-rel-a', false)
  await run('with-meta-csp(script-src *)', 'p5-rel-b', true)
  log('DONE', {})
  app.exit(0)
}
app.whenReady().then(main).catch((e) => { log('FATAL', { message: e.message, stack: String(e.stack) }); app.exit(2) })
