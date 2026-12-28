
import https from 'node:https'
import http2 from 'node:http2'
const BEDROCK_HOST = 'bedrock-runtime.us-east-1.amazonaws.com'
const targetHost = process.env.SEAM_FIXTURE_HOST || '127.0.0.1'
const targetPort = Number(process.env.SEAM_FIXTURE_PORT)
if (!targetPort) throw new Error('SEAM_FIXTURE_PORT missing')
function exactHostname(candidate) {
  let hostname = String(candidate).toLowerCase()
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1)
  return hostname
}
function hostnameFromHostOption(host) {
  if (typeof host !== 'string') return null
  try { return new URL('https://' + host).hostname } catch { return host }
}
// Node-compatible effective host, three states (never collapse distinct
// outcomes), modeled on Node's MERGED options for https.request: URL overloads
// start from the ObjectAssign merge of the URL-derived http options (a
// 'hostname' baseline, never a 'host') with the caller options, options-only
// overloads start from the caller options alone; ClientRequest then resolves
// the connection host via merged.hostname || merged.host || 'localhost',
// throwing for a truthy non-string winner. Consequences (each empirically
// verified against Node):
//   — a caller 'host' NEVER overrides a URL-derived hostname (Node follows the
//     URL hostname for host-only conflicts and ignores non-string/empty host
//     values entirely when the baseline survives);
//   — an own-enumerable 'hostname' of ANY value (including undefined/'')
//     overwrites the URL baseline via ObjectAssign; a falsy merged hostname
//     then consults the own-enumerable 'host', else lands on localhost;
//   — inherited and non-enumerable properties are ignored (ObjectAssign).
//   { state: 'option', host }  — a merged hostname/host value wins
//   { state: 'invalid' }       — Node throws or lands on a non-Bedrock default
//   { state: 'url' }           — the URL-derived hostname wins (URL overloads)
function ownEnumerable(optionsObject, key) {
  return Object.prototype.propertyIsEnumerable.call(optionsObject, key)
}
function nodeOptionHost(optionsObject, urlHostname) {
  // urlHostname: the URL-derived baseline, or null for the options-only
  // overload (no URL input, no baseline).
  if (!optionsObject) return urlHostname !== null ? { state: 'url' } : { state: 'invalid' }
  let mergedHostname
  if (ownEnumerable(optionsObject, 'hostname')) {
    mergedHostname = optionsObject.hostname
  } else {
    mergedHostname = urlHostname
  }
  if (mergedHostname) {
    if (typeof mergedHostname !== 'string') return { state: 'invalid' }
    return { state: 'option', host: mergedHostname }
  }
  if (ownEnumerable(optionsObject, 'host')) {
    const host = optionsObject.host
    if (host) {
      if (typeof host !== 'string') return { state: 'invalid' }
      return { state: 'option', host }
    }
  }
  return { state: 'invalid' }
}
function hostnameFromAuthority(authority) {
  if (typeof authority === 'string') {
    try { return new URL(authority).hostname } catch { return null }
  }
  if (authority instanceof URL) return authority.hostname
  if (authority && typeof authority === 'object') {
    const host = authority.hostname ?? authority.host
    if (typeof host === 'string') {
      try { return new URL('https://' + host).hostname } catch { return host }
    }
  }
  return null
}
const originalConnect = http2.connect
http2.connect = function (authority, options, listener) {
  let rewritten = authority
  const hostname = hostnameFromAuthority(authority)
  if (hostname !== null && exactHostname(hostname) === BEDROCK_HOST) {
    rewritten = 'https://' + targetHost + ':' + targetPort
    options = { ...options, rejectUnauthorized: false }
  }
  return originalConnect.call(this, rewritten, options, listener)
}
const originalRequest = https.request
https.request = function (...args) {
  const urlIndex = args.findIndex((a) => typeof a === 'string' || a instanceof URL)
  const optionsIndex = args.findIndex((a) => a && typeof a === 'object' && !Array.isArray(a) && !(a instanceof URL))
  let url = null
  if (urlIndex >= 0) {
    try { url = typeof args[urlIndex] === 'string' ? new URL(args[urlIndex]) : args[urlIndex] } catch { url = null }
  }
  // Node-compatible host precedence on the merged options: the URL-derived
  // hostname is the baseline that survives caller options lacking 'hostname'
  // (a caller 'host' never overrides it); an own-enumerable 'hostname' of any
  // value overwrites the baseline, a truthy non-string winner throws, and a
  // falsy merged hostname/host lands on the localhost default — all never
  // redirected; only exact-host effective targets rewrite the request.
  const optionsObject = optionsIndex >= 0 ? args[optionsIndex] : undefined
  const optionHost = nodeOptionHost(optionsObject, url ? url.hostname : null)
  const hostname = optionHost.state === 'option'
    ? hostnameFromHostOption(optionHost.host)
    : (optionHost.state === 'url' && url ? url.hostname : null)
  if (hostname === null || exactHostname(hostname) !== BEDROCK_HOST) {
    return originalRequest.apply(this, args)
  }
  if (optionsIndex >= 0) {
    args[optionsIndex] = { ...optionsObject, hostname: targetHost, host: targetHost, port: targetPort, rejectUnauthorized: false }
  } else {
    // (url, callback) overload: rewrite the URL preserving path/query and
    // splice an overriding options object before the callback so the local
    // self-signed fixture TLS validates.
    args[urlIndex] = 'https://' + targetHost + ':' + targetPort + (url.pathname || '/') + (url.search || '')
    const callbackIndex = args.findIndex((a) => typeof a === 'function')
    args.splice(callbackIndex >= 0 ? callbackIndex : args.length, 0, { rejectUnauthorized: false })
  }
  return originalRequest.apply(this, args)
}
