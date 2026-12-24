/**
 * POO-496 — the pauto_* LOCAL error codes, split out of `./project-automations.ts`
 * so zod-free consumers (the transport whitelist in `./types.ts`, the Electron
 * preload graph) can import the constants without evaluating the
 * project-automations schema chain. `project-automations.ts` re-exports them,
 * so every import path keeps working with the same values and the same module
 * instance.
 *
 * The generated contract's own `pauto_*` wire codes are mirrored zod-free in
 * `../admin/contract-codes.ts` (PAUTO_ERROR_CODES — same posture as the other
 * GENERATED contracts).
 */

export const PROJECT_AUTOMATIONS_LOCAL_ERROR_CODES = [
  // raised by the server-core admin adapter: the admin URL is not configured
  // or the admin server is unreachable — a distinct, actionable state from
  // "signed out" (adjudication D7 posture, same as pskill_admin_unreachable).
  'pauto_admin_unreachable',
  // raised by the server-core admin adapter: no signed-in admin session is
  // available, so nothing can be listed, created or claimed.
  'pauto_signed_out',
] as const
export type ProjectAutomationsLocalErrorCode = (typeof PROJECT_AUTOMATIONS_LOCAL_ERROR_CODES)[number]
