/**
 * POO-569 B1 — post-compaction reinjection (善后链的核心).
 *
 * After a compaction the summary is all the model has: the approved plan, the
 * user's key requirements and the recent file work are gone from context
 * (D6/D10/D13). This module puts them BACK as one hidden custom message
 * (`polo.context-restored`, display:false — the main-process event adapter
 * ignores non-assistant messages, so no bubble ever renders), formatted as
 * `<context-restored>` with four verbatim sections. All paths stay RAW
 * absolute paths (协议数据不改写).
 *
 * WHEN (the judgment, plan B1): a `compaction` entry exists and the live
 * model context holds no `polo.context-restored` message. The plan's entry
 * formulation — the last compaction entry sits after the last injected entry
 * (or none exists) — plus one survival guard: a just-appended injection that
 * SURVIVED a later compaction's cut must not be duplicated (the cut keeps the
 * recent tail, the injection is the newest entry, so after a secondary
 * compaction the entry-order test alone would inject twice).
 *
 * WHERE (the call points — plan 最易做错 #1): ONLY inside the turn runtime —
 * at the turn start (before the pre-send compaction judgment) and right after
 * an in-turn compaction succeeded (pre-send success, overflow-recovery
 * success). NEVER in the manual /compact completion path: the worker processes
 * messages concurrently, and an injection racing the next prompt would corrupt
 * the transcript. The manual path is covered instead by the turn-start
 * judgment (the /compact entry is the last compaction → the next turn injects).
 *
 * BUDGET (REINJECT_LIMITS in params.ts): the whole message scales with the
 * window — min(10000, max(2000, floor(window × 0.08))) tokens — and sections
 * are capped individually (plan 4000 chars, requirements 2500/1500 chars,
 * files 4000 tokens, saved-outputs 20 items). Over budget → trim from the
 * LOWEST priority (saved-outputs → read files → modified files → key
 * requirements → plan). The plan always fits its own cap, so the message is
 * never empty once any section survived.
 *
 * Nothing here rewrites the SDK compaction or the summary template (不变项):
 * the injection is one more entry in the transcript.
 */
import { estimateTokens } from '@mariozechner/pi-coding-agent';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { sep } from 'node:path';
import { REINJECT_LIMITS } from './params.ts';
import { branchEntriesOf, POLO_COMPACTION_EVENT_CUSTOM_TYPE, type DerivableSessionEntry } from './compaction.ts';

/** The custom-message type carrying the restored context. */
export const POLO_CONTEXT_RESTORED_CUSTOM_TYPE = 'polo.context-restored';

/** One verbatim user requirement (POO-570 C1). `primary` marks the first one. */
export interface KeyRequirementEntry {
  text: string;
  primary?: boolean;
}

// ---------------------------------------------------------------------------
// POO-569 B3 — the recent-files and saved-outputs sources
// ---------------------------------------------------------------------------

/**
 * The file lists of the LAST compaction entry (the SDK accumulates across
 * compactions: each compaction folds the previous entry's details in and adds
 * the tool calls since — pi-coding-agent compaction.js extractFileOperations).
 * Sessions without a compaction → empty.
 */
export function recentFilesFromEntries(entries: readonly DerivableSessionEntry[]): { read: string[]; modified: string[] } {
  let read: string[] = [];
  let modified: string[] = [];
  for (const entry of entries) {
    if (entry?.type === 'compaction') {
      const details = (entry as { details?: unknown }).details as { readFiles?: unknown; modifiedFiles?: unknown } | undefined;
      read = Array.isArray(details?.readFiles) ? details.readFiles.filter((p): p is string => typeof p === 'string') : [];
      modified = Array.isArray(details?.modifiedFiles) ? details.modifiedFiles.filter((p): p is string => typeof p === 'string') : [];
    }
  }
  return { read, modified };
}

/** One envelope event's path line for the saved-outputs list. */
function savedOutputLine(event: { path?: unknown; bytes?: unknown; estTokens?: unknown }): string | undefined {
  if (typeof event.path !== 'string' || event.path.length === 0) return undefined;
  const bytes = typeof event.bytes === 'number' ? event.bytes : undefined;
  const estTokens = typeof event.estTokens === 'number' ? event.estTokens : undefined;
  const size = bytes !== undefined ? `${(bytes / 1024).toFixed(1)}KB` : 'unknown size';
  const tokens = estTokens !== undefined ? `~${Math.round(estTokens)} tokens` : 'size on disk';
  return `- ${event.path} (${size}, ${tokens} — read the file if you need its full content)`;
}

/**
 * The saved-outputs list (D11/D12): every large tool result the envelope
 * saved to long_responses/ — review P2-2: the NEWEST
 * REINJECT_LIMITS.envelopeListMaxItems entries (the slice itself stays
 * oldest-first for stable reading) — enough for the model to KNOW the full
 * outputs exist on disk and can be retrieved by path.
 *
 * Read shape (review P0-1): appendCompactionEvent writes through
 * sessionManager.appendCustomEntry, which lands a `{ type: 'custom',
 * customType, data }` entry (pi-coding-agent session-manager.js:633) — the
 * same shape scripts/context-budget/report.ts reads. The custom_message
 * shape is a DIFFERENT entry kind (appendCustomMessageEntry) and is never
 * produced here.
 */
export function savedOutputLinesFromEntries(entries: readonly DerivableSessionEntry[]): string[] {
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry?.type !== 'custom' || entry.customType !== POLO_COMPACTION_EVENT_CUSTOM_TYPE) continue;
    const data = entry.data as { kind?: unknown } | undefined;
    if (data?.kind !== 'envelope') continue;
    const line = savedOutputLine(data as Record<string, unknown>);
    if (line) lines.push(line);
  }
  return lines.slice(Math.max(0, lines.length - REINJECT_LIMITS.envelopeListMaxItems));
}

/**
 * Whether a buffer looks BINARY (a NUL byte in the sampled head) — such a
 * file goes back as a path line, never as (garbled) content.
 */
function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8_192);
  return sample.includes(0);
}

/**
 * Paths whose LAST read/write/edit tool call SUCCEEDED (review P0-2, layer 1).
 *
 * The SDK compaction file lists record every path a tool call MENTIONED —
 * regardless of how the call ended (pi-coding-agent compaction/utils.js
 * extractFileOps reads toolCall.arguments.path only) — so a user-DENIED read
 * would otherwise sit in the list like any other. Reinjecting such a path's
 * full text hands prompt injection a way to pull a refused file into context.
 * The pairing is derived HERE from the branch entries (toolCall id →
 * toolResult isError, last call per path wins) and the collector drops every
 * path without a successful result from the candidate lists entirely.
 *
 * No tool-NAME filter: any path-taking tool whose result succeeded is a fine
 * candidate, and the SDK lists only ever contain read/write/edit paths.
 */
export function successfulToolPaths(entries: readonly DerivableSessionEntry[]): ReadonlySet<string> {
  const lastCallIdByPath = new Map<string, string>();
  const isErrorByCallId = new Map<string, boolean>();
  for (const entry of entries) {
    if (entry?.type !== 'message' || !entry.message) continue;
    const { role, content } = entry.message;
    if (role === 'assistant' && Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const shaped = block as { type?: unknown; id?: unknown; arguments?: { path?: unknown } };
        if (shaped.type !== 'toolCall' || typeof shaped.id !== 'string') continue;
        const path = shaped.arguments?.path;
        if (typeof path !== 'string' || path.length === 0) continue;
        lastCallIdByPath.set(path, shaped.id);
      }
    } else if (role === 'toolResult' && typeof entry.message.toolCallId === 'string') {
      isErrorByCallId.set(entry.message.toolCallId, entry.message.isError === true);
    }
  }
  const ok = new Set<string>();
  for (const [path, callId] of lastCallIdByPath) {
    if (isErrorByCallId.get(callId) === false) ok.add(path);
  }
  return ok;
}

/**
 * Filter the SDK compaction file lists down to paths whose latest tool call
 * succeeded (review P0-2, layer 1): a path without a successful result never
 * becomes a reinjection candidate — not even as a path-only line.
 */
export function successfulRecentFiles(
  entries: readonly DerivableSessionEntry[],
  files: { read: readonly string[]; modified: readonly string[] },
): { read: string[]; modified: string[] } {
  const ok = successfulToolPaths(entries);
  return {
    read: files.read.filter(path => ok.has(path)),
    modified: files.modified.filter(path => ok.has(path)),
  };
}

/**
 * The `<recent-files>` section lines (D10): modified files before read files
 * (dedup, modified wins). Within REINJECT_LIMITS a file's FULL content goes
 * back; missing / binary / over the per-file token cap / over the section's
 * remaining budget → a path-only line the model can act on. Paths verbatim.
 *
 * Guards (review P0-2, layers 2+3) — every read is gated BEFORE any content
 * is read:
 *  - containment: the realpath must resolve inside `workingRoot` (the
 *    session's working directory) — a list entry pointing outside (symlink
 *    included) is denied, never read;
 *  - regular file only: statSync().isFile() — devices/FIFOs/directories are
 *    denied (a /dev/zero or FIFO read would hang or balloon memory);
 *  - size: files over REINJECT_LIMITS.fileRereadMaxBytes (64KB) are never
 *    re-read — a path-only line goes back instead (this is the early check
 *    review P1-2 asked for: no unconditional full read before the verdict).
 * Denied entries render as `<file … restored="false" reason="denied" />`.
 */
export function buildRecentFileLines(
  files: { read: readonly string[]; modified: readonly string[] },
  workingRoot?: string,
  io: { readFileSync: (path: string) => Buffer } = { readFileSync: path => readFileSync(path) },
): string[] {
  const lines: string[] = [];
  let usedTokens = 0;
  const seen = new Set<string>();
  // The containment root resolves ONCE; an unresolvable root denies every
  // read (fail closed — a broken cwd must not become a bypass).
  let realRoot: string | null = null;
  if (workingRoot !== undefined) {
    try {
      realRoot = realpathSync(workingRoot);
    } catch {
      realRoot = null;
    }
  }
  const ordered: Array<{ path: string; modified: boolean }> = [
    ...files.modified.map(path => ({ path, modified: true })),
    ...files.read.map(path => ({ path, modified: false })),
  ];
  for (const { path, modified } of ordered) {
    if (seen.has(path)) continue;
    seen.add(path);
    const label = modified ? 'modified' : 'read';
    let real: string | undefined;
    let skipReason: string | undefined;
    try {
      if (!existsSync(path)) {
        skipReason = 'missing';
      } else {
        real = realpathSync(path);
        if (workingRoot !== undefined && (realRoot === null || (real !== realRoot && !real.startsWith(realRoot + sep)))) {
          skipReason = 'denied';
        } else if (real !== undefined) {
          const stat = statSync(real);
          if (!stat.isFile()) {
            skipReason = 'denied';
          } else if (stat.size > REINJECT_LIMITS.fileRereadMaxBytes) {
            skipReason = 'too-large';
          }
        }
      }
    } catch {
      skipReason = skipReason ?? 'missing';
    }
    let content: Buffer | undefined;
    if (!skipReason && real !== undefined) {
      try {
        content = io.readFileSync(real);
      } catch {
        skipReason = 'missing';
      }
      if (content && looksBinary(content)) {
        skipReason = 'binary';
      }
    }
    const tokenCost = content && !skipReason ? estimateTokens({ role: 'user', content: content.toString('utf8'), timestamp: 0 } as Parameters<typeof estimateTokens>[0]) : 0;
    if (!skipReason) {
      if (tokenCost > REINJECT_LIMITS.fileMaxTokens) {
        skipReason = 'too-large';
      } else if (usedTokens + tokenCost > REINJECT_LIMITS.filesMaxTokens) {
        skipReason = 'budget';
      }
    }
    if (skipReason) {
      lines.push(`<file path="${path}" status="${label}" restored="false" reason="${skipReason}" />`);
      continue;
    }
    usedTokens += tokenCost;
    lines.push(`<file path="${path}" status="${label}" restored="true">\n${escapeClosingTags(content!.toString('utf8'))}\n</file>`);
  }
  return lines;
}

/** Section inputs — everything optional; empty inputs yield no message. */
export interface ReinjectionInputs {
  /** The approved plan file's full text (already read; B2 provides the source). */
  planText?: string;
  /** The user's key requirements, best-first; index 0 is the primary one. */
  keyRequirements?: readonly KeyRequirementEntry[];
  /**
   * Recent files, ALREADY prioritized (modified before read) and already
   * formatted as section body lines (B3 provides the source; B1 accepts the
   * shape — one entry per file: full content or a path-only line).
   */
  recentFileLines?: readonly string[];
  /** The saved-outputs list lines (envelope entries; B3 provides the source). */
  savedOutputLines?: readonly string[];
}

/** The details payload persisted with the injected entry. */
export interface ContextRestoredDetails {
  injectedAt: number;
  /** C1: carried verbatim across compactions through this entry's details. */
  keyRequirements?: readonly KeyRequirementEntry[];
}

/**
 * Whether a reinjection is DUE (see the module header). `contextMessages` is
 * the LIVE agent state (deps.session.agent.state.messages).
 */
export function reinjectionDue(
  entries: readonly DerivableSessionEntry[],
  contextMessages: readonly unknown[],
): boolean {
  let lastCompaction = -1;
  let lastRestored = -1;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry?.type === 'compaction') lastCompaction = index;
    if (entry?.type === 'custom_message' && entry.customType === POLO_CONTEXT_RESTORED_CUSTOM_TYPE) lastRestored = index;
  }
  // The plan's entry-order judgment: an injection is only meaningful after a
  // compaction, and only while no injection followed it.
  if (lastCompaction < 0 || lastRestored > lastCompaction) return false;
  // Survival guard: an injection that survived the cut is already in context.
  const inContext = contextMessages.some(message => {
    const shaped = message as { role?: unknown; customType?: unknown };
    return shaped?.role === 'custom' && shaped.customType === POLO_CONTEXT_RESTORED_CUSTOM_TYPE;
  });
  return !inContext;
}

/** Chars/4 density estimate for a section body (the repo-wide estimate shape). */
function estimateSectionTokens(text: string): number {
  if (!text) return 0;
  return estimateTokens({ role: 'user', content: text, timestamp: 0 } as Parameters<typeof estimateTokens>[0]);
}

/** Cap a section body to n chars on a code-point boundary (no astral cuts). */
function capChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return Array.from(text).slice(0, maxChars).join('');
}

/**
 * Review P2-1: verbatim content must not be able to CLOSE the surrounding
 * high-authority structure — a file body containing `</file>` (or a plan /
 * requirement containing `</key-requirements>` / `</context-restored>`)
 * could forge sections after it. Rendered copies escape those closing tags
 * (`</` → `<\/`); the PERSISTED bytes stay verbatim — only the render
 * escapes, and every wrapper is built after escaping so the structure
 * itself stays intact.
 */
function escapeClosingTags(text: string): string {
  return text.replace(/<\/(file|recent-files|saved-outputs|key-requirements|approved-plan|context-restored)>/g, '<\\/$1>');
}

/**
 * The message builder: verbatim sections inside <context-restored>, budgets
 * and the priority trim applied. Null when NOTHING is injectable (plan B1:
 * 无可注入内容不追加空消息 — the caller must not append an empty message).
 *
 * Order (review P1-1, plan B1): the RENDER order follows the Plan —
 * approved-plan, key-requirements, recent-files, saved-outputs — while the
 * TRIM order starts at the LOWEST priority: saved-outputs (whole tier) →
 * recent-files one FILE at a time (the section body orders modified before
 * read, so tail-trimming drops read files first — 修改过的文件 > 读过的文件,
 * two trim tiers from one ordered section) → key requirements one ITEM at a
 * time → the plan (last, never trimmed: it always fits its own char cap).
 */
export function buildReinjectMessage(
  inputs: ReinjectionInputs,
  contextWindowTokens: number,
): { content: string; details: ContextRestoredDetails } | null {
  const totalBudget = REINJECT_LIMITS.totalTokens(contextWindowTokens);

  // --- plan body (highest trim priority: never trimmed) ---
  const planBody = inputs.planText ? escapeClosingTags(capChars(inputs.planText.trim(), REINJECT_LIMITS.planMaxChars)) : '';

  // --- requirement lines (review P1-6): the PRIMARY requirement renders
  // FIRST, the rest newest-first, until the budget is used up. The stored
  // list is chronological (oldest first), so "newest-first" reverses the
  // remainder; items that do not fit are skipped, smaller ones may still
  // fill the remaining budget. The carried/stored list itself stays full.
  const requirementLines: string[] = [];
  {
    const items = (inputs.keyRequirements ?? []).filter(item => typeof item?.text === 'string' && item.text.trim().length > 0);
    const primaryIndex = items.findIndex(item => item.primary);
    const primary = primaryIndex >= 0 ? items[primaryIndex] : items[0];
    let total = 0;
    if (primary) {
      const rest = items.filter((_, index) => index !== primaryIndex);
      for (const item of [primary, ...rest.reverse()]) {
        const isPrimary = item === primary;
        const capped = escapeClosingTags(capChars(item.text.trim(), REINJECT_LIMITS.keyRequirementMaxChars));
        if (total + capped.length > REINJECT_LIMITS.keyRequirementsMaxTotalChars) continue;
        total += capped.length;
        requirementLines.push(isPrimary ? `- [primary requirement] ${capped}` : `- ${capped}`);
      }
    }
  }

  // --- mutable section bodies; tokens are cached per line so a trim
  // subtracts exactly the dropped unit ---
  const fileLines = (inputs.recentFileLines ?? []).filter(line => typeof line === 'string' && line.length > 0);
  const fileTokens = fileLines.map(line => estimateSectionTokens(line));
  // Review P2-1: a saved-output PATH could carry a closing tag too — the
  // escape rides at render (the file-line wrappers were already escaped at
  // their own build site; re-escaping here is a no-op for them).
  const savedOutputLines = (inputs.savedOutputLines ?? []).filter(line => typeof line === 'string' && line.length > 0)
    .slice(0, REINJECT_LIMITS.envelopeListMaxItems)
    .map(line => (line.includes('</') ? escapeClosingTags(line) : line));
  const savedOutputTokens = estimateSectionTokens(savedOutputLines.join('\n'));

  const fileLinesTokens = (): number => fileTokens.reduce((sum, cost) => sum + cost, 0);

  // --- sections in RENDER order (plan B1: approved-plan, key-requirements,
  // recent-files, saved-outputs); each renders only while non-empty ---
  const sections: Array<{ render: () => string }> = [
    {
      render: () => (planBody ? `<approved-plan>\n${planBody}\n</approved-plan>` : ''),
    },
    {
      render: () => (requirementLines.length > 0 ? `<key-requirements>\n${requirementLines.join('\n')}\n</key-requirements>` : ''),
    },
    {
      render: () => (fileLines.length > 0 ? `<recent-files>\n${fileLines.join('\n')}\n</recent-files>` : ''),
    },
    {
      render: () => (savedOutputLines.length > 0 ? `<saved-outputs>\n${savedOutputLines.join('\n')}\n</saved-outputs>` : ''),
    },
  ];

  // --- trim from the LOWEST priority while over budget (review P1-1) ---
  let keptTokens =
    estimateSectionTokens(planBody) +
    estimateSectionTokens(requirementLines.join('\n')) +
    fileLinesTokens() +
    savedOutputTokens;
  while (keptTokens > totalBudget) {
    if (savedOutputLines.length > 0) {
      savedOutputLines.length = 0; // lowest priority: the whole tier goes
      keptTokens -= savedOutputTokens;
    } else if (fileLines.length > 0) {
      const dropped = fileLines.pop(); // one FILE at a time (review P2-6); the
      // body's modified-before-read order makes this drop read files first
      const droppedTokens = fileTokens.pop();
      if (dropped) keptTokens -= droppedTokens ?? estimateSectionTokens(dropped);
    } else if (requirementLines.length > 0) {
      const dropped = requirementLines.pop(); // one requirement at a time —
      // the newest-first order keeps the primary and the newest longest
      keptTokens -= estimateSectionTokens(dropped ?? '');
    } else {
      break; // only the plan is left; it always fits its own cap
    }
  }

  const rendered = sections.map(section => section.render()).filter(body => body.length > 0);
  if (rendered.length === 0) return null;

  const content = [
    '<context-restored>',
    'The conversation was compacted; the following context is restored verbatim (paths are exact).',
    ...rendered,
    '</context-restored>',
  ].join('\n\n');
  return {
    content,
    details: {
      injectedAt: Date.now(),
      // POO-570 C1: the carried list stays FULL (review P1-6 ruling: 存储
      // 不封顶 — the caps apply at render time only).
      ...(requirementLines.length > 0 ? { keyRequirements: inputs.keyRequirements } : {}),
    },
  };
}

/**
 * POO-569 B2: validate and read the approved plan for reinjection. The path
 * must resolve (realpath — symlinks included) INSIDE the session's plans/
 * folder; a marker pointing anywhere else is a containment failure and is
 * skipped, never a read. Missing file → skip. Every skip reports through
 * `note` (the worker wires the `reinject_plan_skipped` diag event) and the
 * function returns undefined — it never throws and never reads outside.
 */
export function readPlanWithinPlansFolder(
  planPath: string | undefined,
  plansFolderPath: string | undefined,
  note?: (reason: string) => void,
): string | undefined {
  if (!planPath || !plansFolderPath) return undefined;
  // The existence probe comes FIRST so a plain missing file reports
  // "missing" instead of a bare realpath ENOENT.
  if (!existsSync(planPath)) {
    note?.(`plan file missing: ${planPath}`);
    return undefined;
  }
  try {
    const real = realpathSync(planPath);
    const realRoot = realpathSync(plansFolderPath);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) {
      note?.(`plan path escapes plans/ folder: ${planPath}`);
      return undefined;
    }
    if (!statSync(real).isFile()) {
      note?.(`plan file not a regular file: ${planPath}`);
      return undefined;
    }
    return readFileSync(real, 'utf8');
  } catch (error) {
    note?.(`plan read failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// POO-570 C1 — the key-requirements source (要求不蒸发, D13/D18)
// ---------------------------------------------------------------------------

/** Flat verbatim text of a user message (string or text blocks; images skipped). */
export function userMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      text += (block as { text?: unknown }).text ?? '';
    }
  }
  return text;
}

// ---------------------------------------------------------------------------
// Review P1-7 — the requirements source is the user's OWN words, not the
// system frames the main process appends to the effective message
// ---------------------------------------------------------------------------

/**
 * The suffix frames the main process appends at send time, each riding as
 * `\n\n<tag>…</tag>` at the message tail (SessionManager's effectiveMessage
 * assembly: system reminders, plan reminders, GenUI state, transfer recaps,
 * project context, the write notice, the file-edit target; pi-agent's
 * buildTurnUserMessage adds the on-demand tool blocks the same way).
 */
const KNOWN_FRAME_TAGS = ['system-reminder', 'file_edit_target', 'active_tools', 'preloaded_tool_schemas'] as const;

/**
 * Fallback only (review P1-7): strips KNOWN suffix frames from a persisted
 * user message. When the raw text rode the prompt (rawTextOf) it is used
 * verbatim instead — stripping cannot recover a frame that is NOT a suffix,
 * and never invents content: it only removes tails.
 */
function stripKnownSuffixFrames(framedText: string): string {
  let text = framedText;
  for (;;) {
    const tag = KNOWN_FRAME_TAGS.find(candidate => text.endsWith(`</${candidate}>`));
    if (!tag) return text;
    const opener = `\n\n<${tag}>`;
    const index = text.lastIndexOf(opener);
    if (index < 0) return text;
    text = text.slice(0, index);
  }
}

/** The gateway's fixed approval message (server-core SessionManager PLAN_APPROVAL_MESSAGE). */
const PLAN_APPROVAL_GATEWAY = 'Plan approved, please execute.';
/**
 * The desktop approval heading — the i18n `plan.approved` string across the
 * seven locales (plan-approval-message.ts renders it as the FIRST line).
 */
const PLAN_APPROVAL_HEADINGS: ReadonlySet<string> = new Set([
  PLAN_APPROVAL_GATEWAY,
  '计划已批准，请执行。',
  'Plan genehmigt, bitte ausführen.',
  'Terv jóváhagyva, kérlek hajtsd végre.',
  'Plan aprobado, por favor ejecútalo.',
  'プランが承認されました。実行してください。',
  'Plan zatwierdzony, wykonaj.',
]);

/**
 * Whether a (recovered) user text is KNOWN system boilerplate rather than
 * the user's own words: pure frame messages (starting with
 * `<system-reminder>`) and plan-approval messages whose first line is the
 * approval heading. 精确排除已知系统样板 (review P1-7).
 */
function isSystemBoilerplate(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith('<system-reminder>')) return true;
  const firstLine = (trimmed.split('\n', 1)[0] ?? '').trim();
  return PLAN_APPROVAL_HEADINGS.has(firstLine);
}

/** Source options for the requirements gatherer (review P1-7). */
export interface KeyRequirementsSourceOptions {
  /**
   * Recovers the RAW user text for a persisted (framed) message. The
   * session-server wires this to its rawUserTextByFramedMessage registry
   * (fed by the prompt's rawUserText field); undefined → fallback stripping.
   */
  rawTextOf?: (framedText: string) => string | undefined;
  /**
   * User texts still ALIVE in the model context (the retained tail after a
   * cut). The model already sees them — re-injecting them would only burn
   * budget (review P2-4: 本轮消息已在保留尾部), so alive texts are skipped.
   */
  liveUserTexts?: ReadonlySet<string>;
}

/**
 * The key-requirements list (POO-570 C1): the user's OWN words, verbatim.
 *
 * Gathering is incremental so the list stays bounded and the PRIMARY
 * requirement never moves:
 *  - the last context-restored entry's details carry the list gathered so
 *    far (跨压缩携带 — the compaction cut removed those user messages from
 *    the MODEL context, not from the jsonl; the carried list is what the
 *    builder persists, uncapped, so nothing evaporates between compactions);
 *  - user messages written AFTER that entry join verbatim at the tail;
 *  - the first requirement overall is marked `primary` (首条标记为主要求
 *    优先保留) and the builder's budget can never push it out.
 *
 * The 2500-char total / 1500-char per-item caps apply at RENDER time (the
 * builder), never to the carried list itself.
 *
 * Source (review P1-7): each user entry's text is the FRAMED message the
 * main process assembled (hidden system frames ride as suffixes). The raw
 * form comes from `source.rawTextOf` when available (the prompt's
 * rawUserText field); otherwise the known suffix frames are stripped.
 * Messages that are pure system boilerplate are excluded entirely.
 */
export function keyRequirementsFromEntries(
  entries: readonly DerivableSessionEntry[],
  source?: KeyRequirementsSourceOptions,
): KeyRequirementEntry[] {
  let carried: KeyRequirementEntry[] = [];
  let carryIndex = -1;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry?.type !== 'custom_message' || entry.customType !== POLO_CONTEXT_RESTORED_CUSTOM_TYPE) continue;
    const details = (entry as { details?: unknown }).details as { keyRequirements?: unknown } | undefined;
    if (Array.isArray(details?.keyRequirements)) {
      carried = (details.keyRequirements as unknown[]).filter((item): item is KeyRequirementEntry =>
        !!item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string',
      );
      carryIndex = index;
    }
  }
  const fresh: KeyRequirementEntry[] = [];
  for (let index = carryIndex + 1; index < entries.length; index++) {
    const entry = entries[index];
    if (entry?.type !== 'message' || entry.message?.role !== 'user') continue;
    const framedText = userMessageText(entry.message.content);
    // Review P2-4: a text the model STILL SEES (the retained tail, this
    // turn's message included once persisted) is already in context — skip.
    if (source?.liveUserTexts?.has(framedText)) continue;
    const raw = source?.rawTextOf?.(framedText);
    const text = typeof raw === 'string' && raw.length > 0 ? raw : stripKnownSuffixFrames(framedText);
    if (isSystemBoilerplate(text)) continue;
    fresh.push({ text });
  }
  const merged = [...carried, ...fresh];
  const first = merged[0];
  if (first) merged[0] = { text: first.text, primary: true };
  return merged;
}

/** The minimal session surface the executor needs (structural — no SDK import). */
interface ReinjectionSession {
  sendCustomMessage(message: { customType: string; content: string; display: boolean; details: unknown }, options?: { triggerTurn?: boolean }): Promise<unknown>;
  agent: { state: { messages: readonly unknown[] } };
  sessionManager?: { getBranch?: () => unknown[] };
}

export interface ReinjectExecutor {
  /** Judge + collect + send. Resolves true when an injection was appended. */
  maybeReinject(): Promise<boolean>;
}

/**
 * The worker-side executor: judge (compaction since the last injection, and
 * no live restored message) → collect (the source functions, filled by B2
 * plan / B3 files / C1 requirements) → build → send. The judgment and the
 * idempotence live HERE so the turn runtime's three call points stay one
 * unconditional line each. Every failure degrades to "no injection" — a
 * reinjection must never break the turn.
 */
export function createReinjectExecutor(deps: {
  session: ReinjectionSession;
  contextWindowTokens: () => number;
  collect?: () => ReinjectionInputs;
  debug?: (message: string) => void;
}): ReinjectExecutor {
  const debug = deps.debug ?? (() => { });
  return {
    async maybeReinject(): Promise<boolean> {
      const entries = branchEntriesOf(deps.session);
      if (!reinjectionDue(entries, deps.session.agent.state.messages)) return false;
      let inputs: ReinjectionInputs;
      try {
        inputs = deps.collect?.() ?? {};
      } catch (error) {
        debug(`reinject collect failed: ${error instanceof Error ? error.message : String(error)}`);
        inputs = {};
      }
      let built: { content: string; details: ContextRestoredDetails } | null;
      try {
        built = buildReinjectMessage(inputs, deps.contextWindowTokens());
      } catch (error) {
        debug(`reinject build failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
      if (!built) return false;
      try {
        // Quiescent append (both call points sit between runs) — no turn.
        await deps.session.sendCustomMessage({
          customType: POLO_CONTEXT_RESTORED_CUSTOM_TYPE,
          content: built.content,
          display: false,
          details: built.details,
        });
        debug(`context restored: ${Math.round(Buffer.byteLength(built.content, 'utf8') / 1024)}KiB injected`);
        return true;
      } catch (error) {
        debug(`reinject send failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
  };
}
