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
 * The tool names whose result CAN vouch for a path (review round-3 R3) — the
 * exact switch list of pi-coding-agent compaction/utils.js
 * extractFileOpsFromMessage, the source of the SDK compaction file lists.
 * SDK built-ins grep/find/ls also take `arguments.path`; their success must
 * never vouch for a REFUSED read on the same path (a denied read + a
 * successful grep would otherwise pull the refused file's full text back in).
 */
const PAIRED_TOOL_NAMES: ReadonlySet<string> = new Set(['read', 'write', 'edit']);

/**
 * Paths whose LAST COMPLETED read/write/edit tool call SUCCEEDED (review
 * P0-2, layer 1; round-3 R3 + P2-5).
 *
 * The SDK compaction file lists record every path a tool call MENTIONED —
 * regardless of how the call ended (pi-coding-agent compaction/utils.js
 * extractFileOps reads toolCall.arguments.path only) — so a user-DENIED read
 * would otherwise sit in the list like any other. Reinjecting such a path's
 * full text hands prompt injection a way to pull a refused file into context.
 * The pairing is derived HERE from the branch entries: only read/write/edit
 * toolCalls pair (R3), and per path the LAST call WITH a toolResult wins
 * (P2-5 — a turn aborted before the final result landed keeps the verdict of
 * the last completed call). The collector drops every path without a
 * successful result from the candidate lists entirely.
 */
export function successfulToolPaths(entries: readonly DerivableSessionEntry[]): ReadonlySet<string> {
  const callIdsByPath = new Map<string, string[]>();
  const isErrorByCallId = new Map<string, boolean>();
  for (const entry of entries) {
    if (entry?.type !== 'message' || !entry.message) continue;
    const { role, content } = entry.message;
    if (role === 'assistant' && Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const shaped = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: { path?: unknown } };
        if (shaped.type !== 'toolCall' || typeof shaped.id !== 'string') continue;
        // R3: the pairing trusts only the tools whose file lists the SDK
        // compaction actually fills — not any path-taking tool.
        if (typeof shaped.name !== 'string' || !PAIRED_TOOL_NAMES.has(shaped.name)) continue;
        const path = shaped.arguments?.path;
        if (typeof path !== 'string' || path.length === 0) continue;
        const callIds = callIdsByPath.get(path) ?? [];
        callIds.push(shaped.id);
        callIdsByPath.set(path, callIds);
      }
    } else if (role === 'toolResult' && typeof entry.message.toolCallId === 'string') {
      isErrorByCallId.set(entry.message.toolCallId, entry.message.isError === true);
    }
  }
  const ok = new Set<string>();
  for (const [path, callIds] of callIdsByPath) {
    // P2-5: walk BACK to the last call that actually produced a result —
    // a trailing result-less call (aborted turn) must not erase the verdict
    // of the completed call before it.
    for (let index = callIds.length - 1; index >= 0; index--) {
      const callId = callIds[index];
      if (callId === undefined) continue;
      const isError = isErrorByCallId.get(callId);
      if (isError === undefined) continue; // no result yet → look further back
      if (isError === false) ok.add(path);
      break;
    }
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
 * Denied entries render as `<file … restored="false" reason="…" />` — the
 * containment failure (realpath outside `workingRoot`, round-3 P2-6) reports
 * the neutral `out_of_workspace`, so the model cannot misread it as the user
 * revoking a permission; a non-regular file stays `denied`.
 */
export function buildRecentFileLines(
  files: { read: readonly string[]; modified: readonly string[] },
  workingRoot: string,
  io: { readFileSync: (path: string) => Buffer } = { readFileSync: path => readFileSync(path) },
): string[] {
  const lines: string[] = [];
  let usedTokens = 0;
  const seen = new Set<string>();
  // The containment root resolves ONCE; an unresolvable root denies every
  // read (fail closed — a broken cwd must not become a bypass).
  let realRoot: string | null = null;
  try {
    realRoot = realpathSync(workingRoot);
  } catch {
    realRoot = null;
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
        // P2-1: the containment check is no longer bypassable by omitting
        // the root (the parameter is required); P2-6: the not-provably-inside
        // cases report the neutral `out_of_workspace`.
        if (realRoot === null || (real !== realRoot && !real.startsWith(realRoot + sep))) {
          skipReason = 'out_of_workspace';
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
      lines.push(`<file path="${escapePathAttribute(path)}" status="${label}" restored="false" reason="${skipReason}" />`);
      continue;
    }
    usedTokens += tokenCost;
    lines.push(`<file path="${escapePathAttribute(path)}" status="${label}" restored="true">\n${escapeClosingTags(content!.toString('utf8'))}\n</file>`);
  }
  return lines;
}

/**
 * Round-3 P2-9: a `"` inside a path would CLOSE the path attribute early and
 * forge the rest of the wrapper line — the attribute value escapes quotes so
 * the boundary stays intact (paths render verbatim otherwise; the escaping
 * lives only in the attribute syntax).
 */
function escapePathAttribute(path: string): string {
  return path.replaceAll('"', '&quot;');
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
  /**
   * R1 (review round-3): the normalized RAW texts of the user messages STILL
   * ALIVE in the model context (`liveKeyRequirementTexts` — same rawTextOf /
   * frame-stripping / approval normalization as the gatherer). RENDER-TIME
   * SKIP ONLY: the carried list itself never loses an alive message, so a
   * later compaction that cuts it finds it in the previous injection's
   * details and restores it (C1 后 U2 在尾部 → 首次注入不渲染；C2 裁掉 U2 →
   * U2 渲染出现).
   */
  aliveRequirementTexts?: ReadonlySet<string>;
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
  // R1: items whose text is still ALIVE in the model context are skipped at
  // RENDER only — the carried list keeps them (the next compaction may cut
  // them, and then they must ride the next injection).
  const requirementLines: string[] = [];
  {
    const items = (inputs.keyRequirements ?? []).filter(item =>
      typeof item?.text === 'string'
      && item.text.trim().length > 0
      && !inputs.aliveRequirementTexts?.has(item.text));
    const primaryIndex = items.findIndex(item => item.primary);
    const primary = primaryIndex >= 0 ? items[primaryIndex] : items[0];
    let total = 0;
    if (primary) {
      // P2-2: with no primary marker the FIRST item is the primary — the
      // remainder filter must drop THAT index, or the first item renders
      // twice (once as the primary, once in the reversed remainder).
      const primaryRenderIndex = primaryIndex >= 0 ? primaryIndex : 0;
      const rest = items.filter((_, index) => index !== primaryRenderIndex);
      for (const item of [primary, ...rest.reverse()]) {
        // Review round-3 P2-2: the label is earned by an actual `primary`
        // marker, not by slot position — a marked item still alive in the
        // context must not promote the next item to "[primary requirement]".
        const isPrimary = item.primary === true;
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

  // R1: the details carry the FULL gathered list whenever one was gathered —
  // even when every item is still alive and none rendered (an alive-only
  // list that never persisted would evaporate at the NEXT compaction: the
  // gatherer scans only entries AFTER the last injection).
  const gatheredRequirements = (inputs.keyRequirements ?? []).filter(item =>
    typeof item?.text === 'string' && item.text.trim().length > 0);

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
      // 不封顶 — the caps apply at render time only; R1: alive items ride too).
      ...(gatheredRequirements.length > 0 ? { keyRequirements: inputs.keyRequirements } : {}),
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
 * The fallback frame table (review P1-7; round-3 R2): the suffix frames the
 * MAIN PROCESS appends at send time (system reminders, the file-edit target)
 * plus the FULL authoritative block list of pi-agent.ts
 * extractPreloadScannableText — the frames BASE-AGENT appends around/inside
 * the message (branch seed, transfer/recovery summaries, skill discovery and
 * hints, the sub-agent catalog, tool preload schemas). The base-agent frames
 * are the ones rawUserText missed before round-3 (R2): the fallback strip is
 * what recovers the raw words when the registry is cold (worker restart).
 */
const KNOWN_FRAME_TAGS = [
  // The main process' own suffix frames (SessionManager's effectiveMessage
  // assembly — not part of the preload-scan list, but still system frames):
  'system-reminder',
  'file_edit_target',
  // The authoritative pi-agent.ts extractPreloadScannableText list:
  'native_skill_discovery',
  'skill_catalog',
  'skill_hints',
  'sub_agents',
  'active_tools',
  'preloaded_tool_schemas',
  'branch_seed_context',
  'session_transfer_summary',
  'conversation_recovery',
  'session_recovery_context',
] as const;

/**
 * Fallback only (review P1-7; round-3 R2): strips the KNOWN frame blocks
 * from a persisted user message — ANYWHERE in the text, not just the tail
 * (branch seed / transfer summaries PREPEND; skill hints and catalogs can
 * sit between parts). When the raw text rode the prompt (rawTextOf) it is
 * used verbatim instead. Never invents content: it only removes whole
 * `<tag>…</tag>` blocks the system assembled.
 */
function stripKnownFrameBlocks(framedText: string): string {
  let text = framedText;
  for (const tag of KNOWN_FRAME_TAGS) {
    text = text.replace(new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, 'g'), '');
  }
  return text;
}

/** The gateway's fixed approval message (server-core SessionManager PLAN_APPROVAL_MESSAGE). */
const PLAN_APPROVAL_GATEWAY = 'Plan approved, please execute.';
/**
 * The desktop approval heading — the i18n `plan.approved` string across the
 * seven locales (plan-approval-message.ts renders it as the FIRST line).
 * Exported for the locale-parity test (round-3 P2-4: a copy change in any
 * locale file goes red here).
 */
export const PLAN_APPROVAL_HEADINGS: ReadonlySet<string> = new Set([
  PLAN_APPROVAL_GATEWAY,
  '计划已批准，请执行。',
  'Plan genehmigt, bitte ausführen.',
  'Terv jóváhagyva, kérlek hajtsd végre.',
  'Plan aprobado, por favor ejecútalo.',
  'プランが承認されました。実行してください。',
  'Plan zatwierdzony, wykonaj.',
]);

/**
 * The bolded label the desktop renders between the approval heading and the
 * user's attached draft (the i18n `plan.additionalUserContext` string across
 * the seven locales).
 */
const PLAN_APPROVAL_CONTEXT_LABELS: ReadonlySet<string> = new Set([
  'Additional user context',
  'Zusätzlicher Benutzerkontext',
  'Contexto adicional del usuario',
  'További felhasználói kontextus',
  '追加のユーザーコンテキスト',
  'Dodatkowy kontekst użytkownika',
  '额外的用户上下文',
]);

/**
 * Round-3 P2-3: an approval message is heading + separator + label + the
 * user's OWN attached draft context (plan-approval-message.ts:
 * `{heading}\n\n---\n\n**{label}**\n\n{draft}`). Only the boilerplate lines
 * are stripped — the draft IS the user's words and stays. Returns undefined
 * when the text is not an approval message; '' when the approval carried no
 * draft.
 */
function stripApprovalBoilerplate(text: string): string | undefined {
  const lines = text.trim().split('\n');
  if (!PLAN_APPROVAL_HEADINGS.has((lines[0] ?? '').trim())) return undefined;
  let rest = lines.slice(1).join('\n').trim();
  for (;;) {
    if (rest.length === 0) return '';
    const head = rest.split('\n', 1)[0]?.trim() ?? '';
    const label = /^\*\*(.*)\*\*$/.exec(head)?.[1];
    if (head === '---' || (label !== undefined && PLAN_APPROVAL_CONTEXT_LABELS.has(label))) {
      rest = rest.split('\n').slice(1).join('\n').trim();
      continue;
    }
    return rest;
  }
}

/**
 * Whether a (recovered) user text is KNOWN system boilerplate rather than
 * the user's own words: pure frame messages (starting with
 * `<system-reminder>`) and empty text. The plan-approval message is no
 * longer blanket-excluded here — round-3 P2-3 strips its boilerplate and
 * keeps the attached draft (an approval WITHOUT a draft strips to '' and
 * fails the empty check below).
 */
function isSystemBoilerplate(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith('<system-reminder>')) return true;
  return false;
}

/**
 * The requirement text ONE user message contributes, normalized EXACTLY the
 * same way for gathering (R1: collection) and for the alive set (R1: render
 * skip) — rawTextOf wins, then the frame-block strip, then the approval
 * draft. undefined = the message contributes nothing (system boilerplate).
 */
function requirementTextOf(framedText: string, rawTextOf?: (framedText: string) => string | undefined): string | undefined {
  const raw = rawTextOf?.(framedText);
  const candidate = typeof raw === 'string' && raw.length > 0 ? raw : stripKnownFrameBlocks(framedText);
  // Round-3 P2-3: an approval message contributes only its attached draft.
  const approvalDraft = stripApprovalBoilerplate(candidate);
  let text = (approvalDraft !== undefined ? approvalDraft : candidate).trim();
  // Review round-3 P2-1: goal continuation prompts are system-generated user
  // messages ("This is not a new user message") — only the supplements the
  // user actually typed count as requirements; the objective/todo/criteria
  // sections are already carried by the goal machinery.
  if (text.includes('<goal_continuation')) {
    const supplementsStart = text.indexOf('User supplements:');
    if (supplementsStart < 0) return undefined;
    const supplements = text.slice(supplementsStart + 'User supplements:'.length);
    const nextSection = supplements.search(/\n(?!- )\S/);
    text = (nextSection >= 0 ? supplements.slice(0, nextSection) : supplements).trim();
  }
  if (isSystemBoilerplate(text)) return undefined;
  return text || undefined;
}

/**
 * R1 (review round-3): the normalized raw texts of the user messages STILL
 * ALIVE in the live model context — computed with the SAME normalization
 * pipeline as the gatherer (`requirementTextOf`), so the builder's render
 * skip compares like with like. The gatherer itself no longer filters by
 * liveness: collection keeps every user message, liveness only decides what
 * RENDERS.
 */
export function liveKeyRequirementTexts(
  messages: readonly unknown[],
  rawTextOf?: (framedText: string) => string | undefined,
): Set<string> {
  const texts = new Set<string>();
  for (const message of messages) {
    const shaped = message as { role?: unknown; content?: unknown };
    if (shaped?.role !== 'user') continue;
    const framed = userMessageText(shaped.content);
    if (framed.length === 0) continue;
    const text = requirementTextOf(framed, rawTextOf);
    if (text !== undefined) texts.add(text);
  }
  return texts;
}

/** Source options for the requirements gatherer (review P1-7). */
export interface KeyRequirementsSourceOptions {
  /**
   * Recovers the RAW user text for a persisted (framed) message. The
   * session-server wires this to its rawUserTextByFramedMessage registry
   * (fed by the prompt's rawUserText field — computed in base-agent since
   * round-3 R2); undefined → fallback frame stripping. R1: the gatherer no
   * longer takes a live-context set — liveness filters at RENDER time
   * (`ReinjectionInputs.aliveRequirementTexts`), never during collection.
   */
  rawTextOf?: (framedText: string) => string | undefined;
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
 * Round-3 R1: collection DROPS NOTHING for being alive — a message still in
 * the retained tail joins the carried list too, so the next compaction that
 * cuts it finds it in the injected entry's details (before this fix the
 * gatherer skipped alive messages entirely and they evaporated forever once
 * a later compaction cut them). What the model still sees is skipped at
 * RENDER time instead (`buildReinjectMessage` + `aliveRequirementTexts`).
 *
 * The 2500-char total / 1500-char per-item caps apply at RENDER time (the
 * builder), never to the carried list itself.
 *
 * Source (review P1-7): each user entry's text is the FRAMED message the
 * main process assembled (hidden system frames ride anywhere in it). The raw
 * form comes from `source.rawTextOf` when available (the prompt's
 * rawUserText field); otherwise the known frame blocks are stripped.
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
    const text = requirementTextOf(framedText, source?.rawTextOf);
    if (text === undefined) continue;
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
