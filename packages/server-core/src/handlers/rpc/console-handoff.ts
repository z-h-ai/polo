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
 * The landing-path rule shared by all three trust layers (renderer capability
 * check, this validation, the Main webview gate's initial-src rule):
 * - starts with exactly one `/` (no protocol-relative `//`),
 * - starts with `/console/handoff`, followed by end-of-string or `/`,
 * - no query, no fragment, no backslash.
 * Anything else means the capability field is malformed or hostile; the
 * handoff is refused without touching the admin backend.
 */
export function isValidConsoleHandoffLanding(landing: string): boolean {
  if (!landing.startsWith('/')) return false
  if (landing.startsWith('//')) return false
  if (landing.includes('?') || landing.includes('#') || landing.includes('\\')) return false
  const prefix = '/console/handoff'
  if (!landing.startsWith(prefix)) return false
  const rest = landing.slice(prefix.length)
  return rest === '' || rest.startsWith('/')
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
