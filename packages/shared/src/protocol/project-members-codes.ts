/**
 * POO-422 (rule 03) — the pm_* LOCAL error codes, split out of
 * `./project-members.ts` so zod-free consumers (the transport whitelist in
 * `./types.ts`, the Electron preload graph) can import the constants without
 * evaluating the project-members schema chain. `project-members.ts`
 * re-exports them, so every existing import path keeps working with the same
 * values and the same module instance.
 */

export const PM_LOCAL_ERROR_CODES = [
  'pm_unavailable_in_personal',
  'pm_service_unavailable',
  'pm_signin_required',
  'pm_scope_changed',
  'pm_personal_projects_unsupported',
  // POO-383 U5: a genuine transport loss (AdminError NETWORK_ERROR / TIMEOUT
  // reaching mapAdminFailure) — distinct from `pm_service_unavailable`, so a
  // dead network and a server-side 5xx never share one sentence (PFR-49).
  'pm_network_unreachable',
] as const
export type PmLocalErrorCode = (typeof PM_LOCAL_ERROR_CODES)[number]
