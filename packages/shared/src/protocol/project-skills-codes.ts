/**
 * POO-422 (rule 03) — the pskill_* LOCAL error codes, split out of
 * `./project-skills.ts` so zod-free consumers (the transport whitelist in
 * `./types.ts`, the Electron preload graph) can import the constants without
 * evaluating the project-skills schema chain. `project-skills.ts` re-exports
 * them, so every existing import path keeps working with the same values and
 * the same module instance.
 */

export const PROJECT_SKILLS_LOCAL_ERROR_CODES = [
  'pskill_unavailable_in_personal',
  'pskill_read_only',
  'pskill_export_failed',
  'pskill_import_read_failed',
  // POO-253 v2: raised by the local submit gate when the machine-local copy's
  // state cannot be evaluated (unknown base version, unreadable content,
  // unfinished discard re-sync) — a stale copy must never bypass conflict
  // protection, so it never rides the admin wire either.
  'pskill_local_state_unknown',
  // POO-331 S6: the chat-side draft registration no longer matches (unknown,
  // expired, scope drift, or the staged package's content hash changed before
  // the user confirmed). Raised locally by pskill:create's draft branch — the
  // bytes are re-read from the staged source path at save time, so the admin
  // wire is never involved.
  'pskill_draft_changed',
] as const
export type ProjectSkillsLocalErrorCode = (typeof PROJECT_SKILLS_LOCAL_ERROR_CODES)[number]
