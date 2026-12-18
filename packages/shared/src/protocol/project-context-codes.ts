/**
 * POO-422 (rule 03) — the pc_* LOCAL error codes, split out of
 * `./project-context.ts` so zod-free consumers (the transport whitelist in
 * `./types.ts`, the Electron preload graph) can import the constants without
 * evaluating the project-context schema chain. `project-context.ts`
 * re-exports them, so every existing import path keeps working with the same
 * values and the same module instance.
 */

/**
 * pc_* codes this client raises at its OWN boundary (never returned by the
 * admin wire, so they must not live in the generated PC_ERROR_CODES): the
 * workspace scope check that refuses to run project files outside an
 * enterprise project, and the local download-to-disk failure (review R-6) —
 * a missing name, a containment refusal or a broken stream is NOT the admin
 * service being down, and the two must not share one "service unavailable"
 * copy. Registered in the transport whitelist through `./types.ts` so the
 * coded-error bridge can carry them to the renderer.
 */
export const PC_LOCAL_ERROR_CODES = [
  'pc_unavailable_in_personal',
  'pc_download_failed',
  // POO-210 batch upload staging: raised by the LOCAL stage/scan channels at
  // the trusted side's own boundary (the admin wire never sees them). The
  // renderer maps each to its own recovery copy — a 200MB+ archive, a bomb
  // guard trip, a corrupt zip, an unreadable source and a staging write
  // failure are five different user-facing sentences.
  'pc_stage_zip_too_large',
  'pc_stage_zip_bomb',
  'pc_stage_zip_invalid',
  'pc_stage_read_failed',
  'pc_stage_write_failed',
  // POO-261 (D10): fetching a project file into the on-device project folder
  // failed — the download grant, the containment check or the atomic write.
  // Deliberately distinct from `pc_download_failed`, which stays scoped to
  // the legacy save-to-~/Downloads flow, so each failure gets its own copy.
  'pc_local_file_failed',
  // POO-383 U5: the four-class error model's boundary codes. A genuine
  // transport loss (AdminError NETWORK_ERROR / TIMEOUT reaching mapAdminFailure)
  // is DISTINCT from a server-side 5xx (`pc_service_unavailable`) — 断网 says
  // 「连不上服务器」, a 5xx says 「服务暂时不可用」, never each other's copy.
  // The local-file upload boundary (missing/unreadable source bytes) and the
  // caller-initiated cancellation split away from `pc_validation_error` for
  // the same reason.
  'pc_network_unreachable',
  'pc_file_unreadable',
  'pc_upload_cancelled',
] as const
export type PcLocalErrorCode = (typeof PC_LOCAL_ERROR_CODES)[number]
