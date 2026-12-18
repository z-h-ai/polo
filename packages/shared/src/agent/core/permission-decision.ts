/**
 * POO-425 (U6, plan design point a/i, spec rule 14): the ONE place where a
 * user answer to a permission card lands in memory. Both backends (Pi and
 * Claude) call `applyPermissionDecision` from `respondToPermission`, so the
 * four grant levels behave identically on both:
 *
 * - `once`  → nothing is remembered;
 * - `session` → location cards write the FOLDER KEYS into the per-session
 *   folder memory; ordinary cards keep the legacy command/domain whitelist
 *   write (single `resolveLegacyAlwaysAllowTarget` source);
 * - `project` → the request's `rememberKey` is upserted into the persistent
 *   remembered-grants store under the bound scope; when the scope is absent
 *   or the write FAILS the answer falls back to the session-level write and
 *   a debug line explains why (「以后都不再问」 never silently loses the
 *   「这次对话都允许」 semantics);
 * - `deny`  → nothing is remembered (spec rule 07 — refusals are one-shot,
 *   the guidance text carries the 「don't touch it again」 instruction).
 *
 * A memory write of a level requires the REQUEST to have offered that level
 * (`grant.session` / `grant.project` strictly true). The host re-validates
 * before forwarding `options.persistent`, so this check is the second gate.
 *
 * Pure orchestration: no I/O of its own besides the store write, no mode
 * logic, no card logic.
 */

import type { PermissionGrantOptions, PermissionSubject } from '@polo-ai/core/types';
import type { PermissionResponseOptions } from '../../protocol/dto.ts';
import { toGrantLevel, type PermissionGrantLevel, type RememberedGrant, type RememberedGrantScope } from './remembered-grants.ts';
import { rememberedGrantsStore, type RememberedGrantsStore } from './remembered-grants-store.ts';
import { LOCAL_ACCESS_GUIDANCE } from './local-access-scope.ts';

// ============================================================
// SESSION-LEVEL STORE (narrow structural interface)
// ============================================================

/** The slice of the PermissionManager the decision writes through. */
export interface PermissionDecisionSessionStore {
  /** Folder memory write (location cards). */
  rememberFolder(folderKey: string): void;
  /** Single legacy write-target source (ordinary cards). */
  resolveLegacyAlwaysAllowTarget(
    baseCommand: string,
    command: string,
  ): { kind: 'domain' | 'command'; key: string } | null;
  whitelistCommand(baseCommand: string): void;
  whitelistDomain(domain: string): void;
}

// ============================================================
// UNATTENDED / DENIAL GUIDANCE (shared by both backends)
// ============================================================

/** POO-425 (rule 12): the prompt types nobody can answer in an unattended session. */
const UNATTENDED_PROMPT_TYPES: ReadonlySet<string> = new Set([
  'local_folder_access',
  'computer_search',
  'catastrophic_command',
]);

/** Whether the capability bit gates this prompt type (rule 12 conversion). */
export function isUnattendedGatedPromptType(promptType: string | undefined): boolean {
  return promptType !== undefined && UNATTENDED_PROMPT_TYPES.has(promptType);
}

/** The request facts the guidance helpers need (a pipeline prompt result). */
export interface PromptGuidanceFacts {
  promptType?: string;
  subject?: PermissionSubject;
  folderKeys?: string[];
  /** The offered remember levels — distinguishes a real asking card (L9). */
  grant?: PermissionGrantOptions;
}

/**
 * The plain target named in a refusal: the app / other project for location
 * cards, the whole computer for search cards, the command for catastrophic
 * cards, else the legacy folder keys.
 */
export function promptDenialTarget(facts: PromptGuidanceFacts): string {
  if (facts.subject?.kind === 'app_folder') return facts.subject.app;
  if (facts.subject?.kind === 'other_project') return facts.subject.project;
  if (facts.promptType === 'computer_search') return 'the whole computer';
  if (facts.promptType === 'catastrophic_command') return 'this command';
  return (facts.folderKeys ?? []).join(', ');
}

/** Rule 12: the model-facing refusal when nobody can answer the card. */
export function unattendedRequestReason(facts: PromptGuidanceFacts): string {
  if (facts.promptType === 'catastrophic_command') return LOCAL_ACCESS_GUIDANCE.catastrophicUnattended();
  return LOCAL_ACCESS_GUIDANCE.unattendedRequest(promptDenialTarget(facts));
}

/** Rule 07: the model-facing refusal after the user chose 不允许. */
export function requestDeniedReason(facts: PromptGuidanceFacts): string {
  if (facts.promptType === 'catastrophic_command') return LOCAL_ACCESS_GUIDANCE.catastrophicDenied();
  return LOCAL_ACCESS_GUIDANCE.requestDenied(promptDenialTarget(facts));
}

// ============================================================
// APPLY PERMISSION DECISION
// ============================================================

export interface ApplyPermissionDecisionInput {
  /** The renderer's answer. */
  allowed: boolean;
  alwaysAllow: boolean;
  /** 「以后都不再问」 rides here (host-validated). */
  options?: PermissionResponseOptions;

  // ---- the request being answered (the backend's pending entry) ----
  promptType?: string;
  toolName: string;
  command: string;
  baseCommand: string;
  /** Location cards only: the folder memory keys. */
  folderKeys?: string[];
  /** Which remember levels the card offered. Absent = legacy shape: nothing is remembered. */
  grant?: PermissionGrantOptions;
  /** What 「以后都不再问」 would write into the project store. */
  rememberKey?: Omit<RememberedGrant, 'createdAt'>;

  // ---- stores ----
  /** Session-level memory (folder memory + command/domain whitelists). */
  permissionManager: PermissionDecisionSessionStore;
  /** Bound project/workspace scope; `null` = no persistent memory. */
  scope: RememberedGrantScope | null;
  /**
   * POO-425 (real-client e2e): 「允许一次」 on a memory-capable location
   * card hands its folder keys to the agent, which covers the same roots for
   * the rest of the current turn.
   */
  onAllowOnceForTurn?: (folderKeys: string[]) => void;
  /** Test seam: defaults to the process-wide remembered-grants store. */
  projectStore?: Pick<RememberedGrantsStore, 'add'>;

  onDebug?: (message: string) => void;
}

export interface ApplyPermissionDecisionResult {
  /** The normalized grant level the answer landed on. */
  level: PermissionGrantLevel;
  /** Whether a persistent (project-level) entry was written. */
  projectWritten: boolean;
}

/**
 * Land one user answer in memory (see module doc). Called by BOTH backends
 * from `respondToPermission` — never branch on the backend here.
 */
export function applyPermissionDecision(input: ApplyPermissionDecisionInput): ApplyPermissionDecisionResult {
  const level = toGrantLevel(input.allowed, input.alwaysAllow, input.options);
  input.onDebug?.(`Permission decision: level=${level}, promptType=${input.promptType ?? '(none)'}`);

  if (level === 'deny') return { level, projectWritten: false };

  if (level === 'once') {
    // POO-425 (real-client e2e): one user ask must not raise a card per
    // tool call. 「允许一次」 on a location card that OFFERS memory covers
    // the same roots until the next human turn; ask-once-only cards (delete
    // / move, whole-computer search) and legacy cards write nothing.
    if (
      input.grant?.session === true
      && input.promptType === 'local_folder_access'
      && input.folderKeys
      && input.folderKeys.length > 0
    ) {
      input.onAllowOnceForTurn?.(input.folderKeys);
    }
    return { level, projectWritten: false };
  }

  if (level === 'project') {
    if (input.grant?.project !== true) {
      // The card never offered the project level (the host should have
      // dropped `persistent` already — this is the second gate). Degrade to
      // the session-level write.
      input.onDebug?.('Persistent grant ignored: the request did not offer the project level');
    } else if (!input.rememberKey) {
      input.onDebug?.('Persistent grant ignored: the request carries no remember key');
    } else if (!input.scope) {
      input.onDebug?.('Persistent grant fell back to session-level: no remembered-grant scope is bound');
      // POO-425 review L4: the fallback is a SESSION-level write — it may
      // only land when the card actually offered 「这次对话都允许」.
      if (input.grant?.session === true) {
        writeSessionLevel(input);
      } else {
        input.onDebug?.('Session memory skipped: the request did not offer the session level');
      }
      return { level, projectWritten: false };
    } else {
      try {
        (input.projectStore ?? rememberedGrantsStore).add(input.scope, input.rememberKey);
        input.onDebug?.(`Persistent grant written (${input.rememberKey.kind} ${input.rememberKey.pattern})`);
        return { level, projectWritten: true };
      } catch (error) {
        input.onDebug?.(`Persistent grant write failed; fell back to session-level: ${String(error)}`);
        // POO-425 review L4: same gate as the scope-less fallback.
        if (input.grant?.session === true) {
          writeSessionLevel(input);
        } else {
          input.onDebug?.('Session memory skipped: the request did not offer the session level');
        }
        return { level, projectWritten: false };
      }
    }
  }

  if (input.grant?.session === true) {
    writeSessionLevel(input);
  } else {
    input.onDebug?.('Session memory skipped: the request did not offer the session level');
  }
  return { level, projectWritten: false };
}

/**
 * The session-level write: folder KEYS for location cards, the legacy
 * command/domain whitelist resolution for ordinary cards — byte-for-byte the
 * historical Claude behavior (POO-179 kept the mismatched legacy targets).
 */
function writeSessionLevel(input: ApplyPermissionDecisionInput): void {
  if (input.promptType === 'local_folder_access') {
    for (const key of input.folderKeys ?? []) {
      input.permissionManager.rememberFolder(key);
      input.onDebug?.(`Scope guard: folder "${key}" remembered for this session`);
    }
    return;
  }
  const legacyTarget = input.permissionManager.resolveLegacyAlwaysAllowTarget(input.baseCommand, input.command);
  if (legacyTarget?.kind === 'domain') {
    input.permissionManager.whitelistDomain(legacyTarget.key);
    input.onDebug?.(`Added domain "${legacyTarget.key}" to always-allowed domains`);
  } else if (legacyTarget?.kind === 'command') {
    input.permissionManager.whitelistCommand(legacyTarget.key);
    input.onDebug?.(`Added "${legacyTarget.key}" to always-allowed commands`);
  }
}

// ============================================================
// DENIAL REASON (POO-425 review L9: the SM second line of defense)
// ============================================================

/**
 * The model-facing reason for a DENIED permission request (rule 07 / rule
 * 12). `SessionManager`'s second line of defense resolves an asking card as
 * `respondToPermission(…, false)` when the session turned unattended
 * mid-flight; the backends' legacy denial text would then tell the model
 * 「User did not allow this」 although NOBODY ever saw a card. When the
 * pending request is one of the nobody-can-answer cards — `computer_search`,
 * `catastrophic_command`, or a `local_folder_access` carrying its structured
 * `subject`/`grant` — and the session cannot ask (`allowAskingUser` is not
 * strictly true), the rule-12 unattended guidance is used instead. Every
 * other denial keeps the caller's fallback text.
 */
export function permissionDenialReason(
  facts: PromptGuidanceFacts,
  allowAskingUser: boolean | undefined,
  fallbackReason: string,
): string {
  if (allowAskingUser !== true && isUnanswerableCard(facts)) {
    return unattendedRequestReason(facts);
  }
  return fallbackReason;
}

/** The card types nobody can answer in an unattended session (rule 12). */
function isUnanswerableCard(facts: PromptGuidanceFacts): boolean {
  if (facts.promptType === 'computer_search' || facts.promptType === 'catastrophic_command') return true;
  if (facts.promptType === 'local_folder_access') {
    return facts.subject !== undefined || facts.grant !== undefined;
  }
  return false;
}
