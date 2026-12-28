
import https from 'node:https'
const BEDROCK_HOST = 'bedrock-runtime.us-east-1.amazonaws.com'
const mode = process.argv[2]
const modeHost = mode === 'lookalike' ? BEDROCK_HOST + '.attacker' : BEDROCK_HOST
const target = 'https://' + modeHost
const inheritedLookalikeHostname = Object.create({ hostname: BEDROCK_HOST + '.attacker' })
const inheritedExactHostname = Object.create({ hostname: BEDROCK_HOST })
function nonEnumHostnameOptions(value) {
  const options = { method: 'GET' }
  Object.defineProperty(options, 'hostname', { value, enumerable: false })
  return options
}
setTimeout(() => { console.log('HARNESS-TIMEOUT'); process.exit(3) }, 30000).unref()
function shape(label, makeRequest) {
  return new Promise((resolve) => {
    let req
    try {
      req = makeRequest((res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => { body += chunk })
        res.on('end', () => resolve({ shape: label, ok: true, status: res.statusCode, body }))
      })
    } catch (error) {
      // https.request throws synchronously for invalid option values.
      resolve({ shape: label, ok: false, code: error.code ?? String(error) })
      return
    }
    req.on('error', (error) => resolve({ shape: label, ok: false, code: error.code ?? String(error) }))
    req.end()
  })
}
const results = await Promise.all([
  shape('options-only', (cb) => https.request({ hostname: modeHost, port: 443, path: '/shape/options-only', method: 'GET' }, cb)),
  shape('string-options', (cb) => https.request(target + '/shape/string-options', { method: 'GET' }, cb)),
  shape('url-options', (cb) => https.request(new URL(target + '/shape/url-options'), { method: 'GET' }, cb)),
  shape('string-callback', (cb) => https.request(target + '/shape/string-callback', cb)),
  shape('url-callback', (cb) => https.request(new URL(target + '/shape/url-callback'), cb)),
  // URL/options precedence conflicts (fixed combinations, both input kinds):
  // explicit options.hostname must override the URL hostname in Node, so the
  // effective target decides redirection.
  shape('conflict-string-exact-url-lookalike-hostname', (cb) => https.request('https://' + BEDROCK_HOST + '/shape/conflict-a', { hostname: BEDROCK_HOST + '.attacker', method: 'GET' }, cb)),
  shape('conflict-string-lookalike-url-exact-hostname', (cb) => https.request('https://' + BEDROCK_HOST + '.attacker' + '/shape/conflict-b', { hostname: BEDROCK_HOST, method: 'GET' }, cb)),
  shape('conflict-url-exact-url-lookalike-hostname', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '/shape/conflict-c'), { hostname: BEDROCK_HOST + '.attacker', method: 'GET' }, cb)),
  shape('conflict-url-lookalike-url-exact-hostname', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '.attacker' + '/shape/conflict-d'), { hostname: BEDROCK_HOST, method: 'GET' }, cb)),
  // Empty-string hostname must fall back to the non-empty host (never to the
  // URL hostname) — same precedence matrix with hostname:'' in both input kinds.
  shape('conflict-empty-string-exact-url-lookalike-host', (cb) => https.request('https://' + BEDROCK_HOST + '/shape/conflict-e', { hostname: '', host: BEDROCK_HOST + '.attacker', method: 'GET' }, cb)),
  shape('conflict-empty-string-lookalike-url-exact-host', (cb) => https.request('https://' + BEDROCK_HOST + '.attacker' + '/shape/conflict-f', { hostname: '', host: BEDROCK_HOST, method: 'GET' }, cb)),
  shape('conflict-empty-url-exact-url-lookalike-host', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '/shape/conflict-g'), { hostname: '', host: BEDROCK_HOST + '.attacker', method: 'GET' }, cb)),
  shape('conflict-empty-url-lookalike-url-exact-host', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '.attacker' + '/shape/conflict-h'), { hostname: '', host: BEDROCK_HOST, method: 'GET' }, cb)),
  // Invalid explicit hostname values: Node never sends these to the exact
  // Bedrock host (empty hostname lands on a non-Bedrock default, non-string
  // throws ERR_INVALID_ARG_TYPE) — the preload must not redirect either.
  shape('invalid-string-exact-url-empty-hostname', (cb) => https.request('https://' + BEDROCK_HOST + '/shape/invalid-a', { hostname: '', method: 'GET' }, cb)),
  shape('invalid-url-exact-url-empty-hostname', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '/shape/invalid-b'), { hostname: '', method: 'GET' }, cb)),
  shape('invalid-string-exact-url-nonstring-hostname', (cb) => https.request('https://' + BEDROCK_HOST + '/shape/invalid-c', { hostname: 123, method: 'GET' }, cb)),
  shape('invalid-url-exact-url-nonstring-hostname', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '/shape/invalid-d'), { hostname: 123, method: 'GET' }, cb)),
  // Inherited (proto) and non-enumerable hostname properties are ignored by
  // Node's ObjectAssign merge — the effective target is the URL hostname.
  //   inherited/nonenum lookalike hostname on an exact URL → redirected
  //   inherited/nonenum exact hostname on a lookalike URL → not redirected
  shape('inherited-string-exact-url-lookalike-hostname', (cb) => https.request('https://' + BEDROCK_HOST + '/shape/inherited-a', inheritedLookalikeHostname, cb)),
  shape('inherited-string-lookalike-url-exact-hostname', (cb) => https.request('https://' + BEDROCK_HOST + '.attacker' + '/shape/inherited-b', inheritedExactHostname, cb)),
  shape('inherited-url-exact-url-lookalike-hostname', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '/shape/inherited-c'), inheritedLookalikeHostname, cb)),
  shape('inherited-url-lookalike-url-exact-hostname', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '.attacker' + '/shape/inherited-d'), inheritedExactHostname, cb)),
  shape('nonenum-string-exact-url-lookalike-hostname', (cb) => https.request('https://' + BEDROCK_HOST + '/shape/nonenum-a', nonEnumHostnameOptions(BEDROCK_HOST + '.attacker'), cb)),
  shape('nonenum-string-lookalike-url-exact-hostname', (cb) => https.request('https://' + BEDROCK_HOST + '.attacker' + '/shape/nonenum-b', nonEnumHostnameOptions(BEDROCK_HOST), cb)),
  shape('nonenum-url-exact-url-lookalike-hostname', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '/shape/nonenum-c'), nonEnumHostnameOptions(BEDROCK_HOST + '.attacker'), cb)),
  shape('nonenum-url-lookalike-url-exact-hostname', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '.attacker' + '/shape/nonenum-d'), nonEnumHostnameOptions(BEDROCK_HOST), cb)),
  // Own-enumerable undefined hostname: explicit but invalid — never redirected.
  shape('undef-string-exact-url-undefined-hostname', (cb) => https.request('https://' + BEDROCK_HOST + '/shape/undef-a', { hostname: undefined, method: 'GET' }, cb)),
  shape('undef-url-exact-url-undefined-hostname', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '/shape/undef-b'), { hostname: undefined, method: 'GET' }, cb)),
  // Own-enumerable invalid host field (non-string / empty): the URL hostname
  // baseline survives, so Node follows the exact URL and these DO redirect.
  shape('nonstringhost-string-exact-url-nonstring-host', (cb) => https.request('https://' + BEDROCK_HOST + '/shape/nonstringhost-a', { host: 123, method: 'GET' }, cb)),
  shape('nonstringhost-url-exact-url-nonstring-host', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '/shape/nonstringhost-b'), { host: 123, method: 'GET' }, cb)),
  shape('emptyhost-string-exact-url-empty-host', (cb) => https.request('https://' + BEDROCK_HOST + '/shape/emptyhost-a', { host: '', method: 'GET' }, cb)),
  shape('emptyhost-url-exact-url-empty-host', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '/shape/emptyhost-b'), { host: '', method: 'GET' }, cb)),
  // Host-only conflicts (own-enumerable 'host' without 'hostname'): the URL
  // hostname baseline survives ObjectAssign, so the effective target is the
  // URL hostname regardless of the caller host — exact URLs redirect,
  // lookalike URLs stay direct.
  shape('hostonly-string-exact-url-lookalike-host', (cb) => https.request('https://' + BEDROCK_HOST + '/shape/hostonly-a', { host: BEDROCK_HOST + '.attacker', method: 'GET' }, cb)),
  shape('hostonly-string-lookalike-url-exact-host', (cb) => https.request('https://' + BEDROCK_HOST + '.attacker' + '/shape/hostonly-b', { host: BEDROCK_HOST, method: 'GET' }, cb)),
  shape('hostonly-url-exact-url-lookalike-host', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '/shape/hostonly-c'), { host: BEDROCK_HOST + '.attacker', method: 'GET' }, cb)),
  shape('hostonly-url-lookalike-url-exact-host', (cb) => https.request(new URL('https://' + BEDROCK_HOST + '.attacker' + '/shape/hostonly-d'), { host: BEDROCK_HOST, method: 'GET' }, cb)),
])
console.log('HARNESS:' + JSON.stringify(results))
process.exit(0)
