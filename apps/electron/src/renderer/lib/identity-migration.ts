/**
 * POO-487 — the one-shot 「称呼」→姓名 migration (IDNC-07).
 *
 * Legacy preference: `prefs.name` (the old "称呼", a local-only string fed to
 * the system prompt). POO-487 retires it: the user's name is account data.
 * On the first signed-in session of a launch:
 *  1. a non-empty legacy name on an account whose server displayName is still
 *     empty is PATCHed to the server (fill-if-null; truncated to the server's
 *     1–64 rule so an oversized legacy value cannot retry forever);
 *  2. after a successful PATCH — or when the server already has a name —
 *     prefs.name is cleared locally so it is never read again;
 *  3. a failed PATCH keeps the value for the next launch (silent retry,
 *     nothing surfaced, onboarding never blocked).
 *
 * Pure-ish: every effect rides injected bridges so tests drive it without
 * files, network or the App tree.
 */

export interface LegacyNameMigrationInput {
  /** The legacy local value (already parsed out of preferences.json). */
  legacyName: string | null | undefined
  /** The server-side personal-space name as of the last verified read. */
  serverDisplayName: string | null | undefined
  /** trim-then-1–64 rule (mirrors the server contract). */
  maxNameLength?: number
  /** Bridges — all injected so tests never touch electronAPI. */
  updateProfile: (displayName: string) => Promise<{ success: boolean }>
  clearLegacyName: () => Promise<void>
}

export type LegacyNameMigrationOutcome =
  | 'nothing-to-migrate'
  | 'migrated'
  | 'server-already-set'
  | 'patch-failed-retry-next-launch'

export async function runLegacyNameMigration(
  input: LegacyNameMigrationInput,
): Promise<LegacyNameMigrationOutcome> {
  const maxNameLength = input.maxNameLength ?? 64
  const legacyName = (input.legacyName ?? '').trim().slice(0, maxNameLength)
  if (!legacyName) return 'nothing-to-migrate'

  if (!(input.serverDisplayName ?? '').trim()) {
    let patched = false
    try {
      patched = (await input.updateProfile(legacyName)).success === true
    } catch {
      patched = false
    }
    if (!patched) return 'patch-failed-retry-next-launch'
    // Success: retire the local copy so it is never read (or re-migrated).
    try {
      await input.clearLegacyName()
    } catch {
      // The server name landed; a failed local clear still ends migration —
      // the next launch's empty server-name gate just PATCHes the same value
      // again (idempotent fill-if-null).
    }
    return 'migrated'
  }

  // The server already has a name: the local copy is stale — retire it.
  try {
    await input.clearLegacyName()
  } catch {
    // Best-effort; nothing reads it anymore.
  }
  return 'server-already-set'
}
