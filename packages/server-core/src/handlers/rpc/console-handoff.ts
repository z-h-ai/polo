import { z } from 'zod'
import type { ConsoleHandoffTicket } from '@polo-ai/shared/admin'

/**
 * POO-326: input of the console-handoff ticket RPC (polo-admin POL-353,
 * contract C1). `target` is the only field the wire request carries; `landing`
 * is the server-advertised landing path from `GET /api/me/admin-entries`
 * (contract C6) and is used ONLY to assemble the browser destination — the
 * desktop never trusts a renderer-supplied redirect target, so this module
 * re-validates it against the same rule the renderer and the Main-process
 * gate apply, and refuses to call the admin backend when it does not hold.
 */
export const AdminConsoleHandoffRpcInputSchema = z.object({
  target: z.enum(['enterprise', 'creator']),
  landing: z.string().min(1).max(512),
}).strict()

export type AdminConsoleHandoffRpcInput = z.infer<typeof AdminConsoleHandoffRpcInputSchema>

/**
 * Dot segments are never legitimate in the landing path: `/console/handoff/../pay/handoff`
 * climbs out of the landing prefix, and URL resolvers normalize it AFTER any
 * prefix check would have passed. Literal, single-encoded (`%2e`) and
 * double-encoded (`%252e`) spellings are all rejected — the same discipline
 * the backend's shared landing rule applies (POO-326 review 建议5).
 */
function hasDisguisedDotSegment(path: string): boolean {
  let candidate = path
  for (let round = 0; round < 4; round += 1) {
    if (candidate.split('/').some(segment => segment === '.' || segment === '..')) return true
    // ANY percent sign triggers a decode attempt: an invalid escaping (bare
    // `%zz`) throws and counts as hostile, never as a landing path.
    if (!candidate.includes('%')) return false
    try {
      candidate = decodeURIComponent(candidate)
    } catch {
      return true
    }
  }
  // POO-326 r2 review: percent signs surviving the decode budget mean the
  // encoding depth exceeded it (a 5+-layer `%2525…2e` dot segment would only
  // surface after more rounds). Fail closed — the backend never advertises
  // an encoded landing, and a path with a legitimate literal `%` (`%25`)
  // already fails the throw branch one round in, so nothing honest is lost.
  if (candidate.includes('%')) return true
  return candidate.split('/').some(segment => segment === '.' || segment === '..')
}

/**
 * The landing-path rule shared by all three trust layers (renderer capability
 * check, this validation, the Main webview gate's initial-src rule):
 * - starts with exactly one `/` (no protocol-relative `//`),
 * - starts with `/console/handoff`, followed by end-of-string or `/`,
 * - no query, no fragment, no backslash, no control character, no dot
 *   segment in any spelling (literal, single- or double-encoded).
 * Anything else means the capability field is malformed or hostile; the
 * handoff is refused without touching the admin backend.
 */
export function isValidConsoleHandoffLanding(landing: string): boolean {
  if (!landing.startsWith('/')) return false
  if (landing.startsWith('//')) return false
  if (landing.includes('?') || landing.includes('#') || landing.includes('\\')) return false
  // POO-326 r2 review: WHATWG URL parsing strips TAB/LF/CR BEFORE dot-segment
  // normalization, so `/console/handoff/\t../pay/handoff` reaches the guest
  // as `/console/pay/handoff` — control characters are hostile outright.
  if (/[\t\n\r]/.test(landing)) return false
  const prefix = '/console/handoff'
  if (!landing.startsWith(prefix)) return false
  const rest = landing.slice(prefix.length)
  if (rest !== '' && !rest.startsWith('/')) return false
  return !hasDisguisedDotSegment(landing)
}

const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1'])

/**
 * POO-326: builds the ONE browser destination the embedded console may open —
 * the trusted configured admin origin, the server-advertised landing path
 * (validated above), and the single-use ticket in the URL fragment. Same
 * origin discipline as `paymentHandoffUrl`: http only to the controlled
 * loopback development set, https off-loopback, never credentialed origins.
 */
export function consoleHandoffUrl(adminOrigin: string, landing: string, ticket: ConsoleHandoffTicket): string {
  if (!isValidConsoleHandoffLanding(landing)) throw new Error('invalid_console_handoff_landing')
  const origin = new URL(adminOrigin)
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password) throw new Error('invalid_admin_origin')
  const hostname = origin.hostname.toLowerCase()
  if (origin.protocol === 'http:' && !loopbackHosts.has(hostname === '[::1]' ? '::1' : hostname)) {
    throw new Error('invalid_admin_origin')
  }
  return new URL(`${landing}#ticket=${encodeURIComponent(ticket.ticket)}`, origin.origin).toString()
}
