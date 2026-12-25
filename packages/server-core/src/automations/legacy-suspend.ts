/**
 * POO-500 PA-LEGACY (D9/Q9-C): legacy workspace automations suspend-at-boot.
 *
 * Workspace-level automations are retired: instead of migrating (Q9-C —
 * explicitly NOT migrated) or deleting user config, every matcher in the
 * workspace `automations.json` is suspended by writing `enabled: false`
 * (the engine's existing semantics — `matchesBasePredicate` drops matchers
 * with `enabled === false`, so nothing fires again). The file itself is
 * preserved untouched otherwise: other fields, unknown top-level keys and
 * formatting style are kept so a future un-retirement or manual restore
 * only has to flip the flag back.
 *
 * Runs synchronously right BEFORE the workspace AutomationSystem is
 * constructed (SessionManager.setupConfigWatcher), so the in-memory config
 * the engine loads is already fully suspended — no scheduler tick can fire
 * a legacy matcher between boot and suspend. Called once per workspace on
 * eager boot activation and again on client connect; idempotent — a second
 * run sees every matcher already `enabled: false` and does not rewrite the
 * file (mtime unchanged).
 *
 * Fail-soft by design (automations must never break agent startup): a
 * missing file, a malformed JSON body or a write failure is reported in the
 * result/log and skipped, never thrown.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolveAutomationsConfigPath } from '@polo-ai/shared/automations/resolve-config-path'

export interface LegacyAutomationsSuspendResult {
  /** Matchers moved to `enabled: false` by THIS call (0 when nothing to do). */
  suspended: number
  /** Matcher entries seen under the config (diagnostics only). */
  matchers: number
  /** True when the config file exists and was readable. */
  filePresent: boolean
  /** True when the resulting config was written back to disk. */
  written: boolean
}

/**
 * Matcher containers the engine's own backfill pass understands — the
 * current `automations` map plus the two legacy aliases (`tasks`/`hooks`)
 * old files may still carry. Suspending all three keeps "every matcher is
 * suspended" true regardless of which container a file uses.
 */
const MATCHER_CONTAINER_KEYS = ['automations', 'tasks', 'hooks'] as const

/**
 * Suspend every matcher in the workspace automations.json (`enabled: false`).
 * Idempotent: matchers already suspended are not rewritten and the file is
 * only written when at least one matcher actually changed.
 */
export function suspendLegacyWorkspaceAutomations(workspaceRootPath: string): LegacyAutomationsSuspendResult {
  const idle: LegacyAutomationsSuspendResult = { suspended: 0, matchers: 0, filePresent: false, written: false }
  const configPath = resolveAutomationsConfigPath(workspaceRootPath)

  if (!existsSync(configPath)) {
    return idle
  }

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf-8'))
  } catch {
    // Malformed config: the engine treats it as empty; leave the user's file
    // exactly as-is rather than "fixing" it into a suspended shape.
    return idle
  }

  if (raw === null || typeof raw !== 'object') return idle

  const obj = raw as Record<string, unknown>
  let suspended = 0
  let matchers = 0

  for (const key of MATCHER_CONTAINER_KEYS) {
    const container = obj[key]
    if (!container || typeof container !== 'object') continue
    for (const matcherList of Object.values(container as Record<string, unknown>)) {
      if (!Array.isArray(matcherList)) continue
      for (const matcher of matcherList) {
        if (matcher === null || typeof matcher !== 'object' || Array.isArray(matcher)) continue
        matchers++
        if ((matcher as Record<string, unknown>).enabled !== false) {
          ;(matcher as Record<string, unknown>).enabled = false
          suspended++
        }
      }
    }
  }

  if (suspended === 0) {
    // Already fully suspended (or file has no matchers) — do NOT rewrite;
    // preserves mtime/formatting so repeated boots are true no-ops.
    return { suspended: 0, matchers, filePresent: true, written: false }
  }

  try {
    // Same serialization the engine's own config writers use.
    writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n', 'utf-8')
    return { suspended, matchers, filePresent: true, written: true }
  } catch {
    // Write failure: report nothing changed on disk; the in-memory engine
    // still loads the (possibly unsuspended) file, but startup continues.
    return { suspended: 0, matchers, filePresent: true, written: false }
  }
}
