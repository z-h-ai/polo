/**
 * POO-422 (rule 03) — the myapps_* LOCAL error codes, split out of
 * `./my-apps.ts` so zod-free consumers (the transport whitelist in
 * `./types.ts`, the Electron preload graph) can import the constants without
 * evaluating the my-apps schema chain. `my-apps.ts` re-exports them, so every
 * existing import path keeps working with the same values and the same module
 * instance.
 */

export const MYAPPS_LOCAL_ERROR_CODES = [
  'myapps_service_unavailable',
  'myapps_signin_required',
  'myapps_scope_changed',
] as const
export type MyAppsLocalErrorCode = (typeof MYAPPS_LOCAL_ERROR_CODES)[number]
