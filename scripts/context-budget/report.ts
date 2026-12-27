#!/usr/bin/env bun
/**
 * Context budget report (POO-351 U1) — read-only usage analyzer for Pi sessions.
 *
 * Reads `.pi-sessions/*.jsonl` conversation logs. In pi-ai (`@mariozechner/pi-ai`),
 * every provider (Anthropic, OpenAI Completions, OpenAI Responses) normalizes
 * `message.usage = { input, output, cacheRead, cacheWrite, totalTokens, cost }` so
 * that `input` is **non-cached, non-cache-write input tokens** (already excluding
 * `cacheRead` and `cacheWrite`):
 *
 *   - total prompt tokens (`totalInput`) = `input + cacheRead + cacheWrite`
 *   - cache hit (`cacheRead`)            = tokens served from prompt cache
 *   - uncached / miss (`miss`)           = `input + cacheWrite`
 *   - hit rate                           = `ΣcacheRead / ΣtotalInput` (always in [0, 1])
 *
 * Reports, per request and per session:
 *
 *   - totalInput / cache-hit / uncached (`miss`) / output tokens
 *   - per-user-turn start hit rate (first assistant request after each `role ===
 *     'user'` message), plus the max and total miss at turn starts
 *   - session aggregate hit rate (`ΣcacheRead / ΣtotalInput`) and the miss token total
 *   - the first request's total prompt tokens (`input + cacheRead + cacheWrite` —
 *     with near-zero conversation content this approximates fixed per-request
 *     overhead) — no fabricated numbers
 *   - providers that never report cache usage (every request has
 *     `cacheRead === 0 && cacheWrite === 0`) are flagged `cacheReported: false`
 *     and the text output says so instead of presenting a hit-rate conclusion
 *
 * Optional `--capture <interceptor.log>` parses curl-formatted request bodies
 * and reports the character share of tool definitions, system prompt,
 * `<native_skill_discovery>` / `<skill_catalog>` blocks, and conversation history.
 * Only character counts are printed — never log content.
 *
 * Usage:
 *   bun scripts/context-budget/report.ts <path>... [--json]
 *   bun scripts/context-budget/report.ts --compare <off-path> <on-path> [--json]
 *   bun scripts/context-budget/report.ts [path...] --capture <interceptor.log> [--json]
 *
 * `<path>` may be a session directory, a workspace directory, or a `.jsonl`
 * file. Directories are searched recursively for `.pi-sessions/*.jsonl`.
 *
 * Pure helpers are exported for tests; the CLI entry is guarded by
 * `import.meta.main`.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, basename, resolve } from 'path';

// ── Session usage parsing ─────────────────────────────────────────────────

/** Usage fields of one assistant request (pi-ai normalized semantics). */
export interface SessionRequest {
  /** Raw pi-ai `usage.input` (non-cached, non-cache-write input tokens). */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Total prompt tokens sent to the model: `input + cacheRead + cacheWrite`. */
  totalInput: number;
  /** Uncached prompt tokens (not served from cache): `input + cacheWrite`. */
  miss: number;
  /** True for the first assistant request after a user message (and for the file's first request). */
  isTurnStart: boolean;
  provider?: string;
  model?: string;
}

/** Parse the ordered assistant requests (with turn-start markers) from a .pi-sessions JSONL body. */
export function parseSessionRequests(content: string): SessionRequest[] {
  const requests: SessionRequest[] = [];
  // The file's first assistant request counts as a turn start: a fresh file
  // begins a conversation, so it can never be a mid-turn continuation.
  let awaitingTurnStart = true;

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue; // tolerate torn/foreign lines instead of failing the whole file
    }
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as { type?: unknown; message?: { role?: unknown; usage?: Record<string, unknown>; provider?: unknown; model?: unknown } };
    if (record.type !== 'message' || !record.message || typeof record.message !== 'object') continue;
    const role = record.message.role;
    if (role === 'user') {
      awaitingTurnStart = true;
      continue;
    }
    if (role !== 'assistant') continue;
    const usage = record.message.usage;
    if (!usage || typeof usage !== 'object' || typeof usage.input !== 'number') continue;

    const input = usage.input;
    const cacheRead = typeof usage.cacheRead === 'number' ? usage.cacheRead : 0;
    const cacheWrite = typeof usage.cacheWrite === 'number' ? usage.cacheWrite : 0;
    const output = typeof usage.output === 'number' ? usage.output : 0;
    const totalInput = input + cacheRead + cacheWrite;
    const miss = input + cacheWrite;
    // Failed/aborted assistant placeholder records (e.g. stop_reason error or
    // aborted) carry all-zero usage — nothing was billed. Skip them WITHOUT
    // clearing the turn-start marker so the real successful retry right after
    // keeps isTurnStart: true and firstRequest never points at a dead record.
    if (totalInput === 0 && output === 0) continue;
    requests.push({
      input,
      output,
      cacheRead,
      cacheWrite,
      totalInput,
      miss,
      isTurnStart: awaitingTurnStart,
      provider: typeof record.message.provider === 'string' ? record.message.provider : undefined,
      model: typeof record.message.model === 'string' ? record.message.model : undefined,
    });
    awaitingTurnStart = false;
  }
  return requests;
}

/** Aggregate statistics for one session file (or any list of requests). */
export interface SessionStats {
  requestCount: number;
  totals: {
    /** Sum of raw pi-ai `usage.input`. */
    input: number;
    /** Sum of total prompt tokens (`input + cacheRead + cacheWrite`). */
    totalInput: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    /** Sum of uncached prompt tokens (`input + cacheWrite`). */
    miss: number;
  };
  /** `ΣcacheRead / ΣtotalInput`; null when there are no requests or `ΣtotalInput === 0`. */
  aggregateHitRate: number | null;
  /**
   * False when EVERY request has cacheRead === 0 && cacheWrite === 0 — the
   * provider does not report cache usage, so no hit-rate conclusion is valid.
   */
  cacheReported: boolean;
  /** Turn-start rollup; null when the session has no turn-start requests. */
  turnStart: {
    count: number;
    input: number;
    totalInput: number;
    cacheRead: number;
    cacheWrite: number;
    hitRate: number | null;
    missMax: number;
    missSum: number;
  } | null;
  firstRequest: { totalInput: number; input: number; cacheRead: number; cacheWrite: number; miss: number } | null;
}

export function analyzeRequests(requests: SessionRequest[]): SessionStats {
  const totals = { input: 0, totalInput: 0, output: 0, cacheRead: 0, cacheWrite: 0, miss: 0 };
  let turnStartCount = 0;
  let turnStartInput = 0;
  let turnStartTotalInput = 0;
  let turnStartCacheRead = 0;
  let turnStartCacheWrite = 0;
  let turnStartMissMax = 0;
  let turnStartMissSum = 0;
  let cacheReported = false;

  for (const r of requests) {
    totals.input += r.input;
    totals.totalInput += r.totalInput;
    totals.output += r.output;
    totals.cacheRead += r.cacheRead;
    totals.cacheWrite += r.cacheWrite;
    totals.miss += r.miss;
    if (r.cacheRead !== 0 || r.cacheWrite !== 0) cacheReported = true;
    if (r.isTurnStart) {
      turnStartCount += 1;
      turnStartInput += r.input;
      turnStartTotalInput += r.totalInput;
      turnStartCacheRead += r.cacheRead;
      turnStartCacheWrite += r.cacheWrite;
      turnStartMissMax = Math.max(turnStartMissMax, r.miss);
      turnStartMissSum += r.miss;
    }
  }

  const firstReq = requests[0];
  return {
    requestCount: requests.length,
    totals,
    aggregateHitRate: totals.totalInput > 0 ? totals.cacheRead / totals.totalInput : null,
    cacheReported,
    turnStart: turnStartCount > 0
      ? {
          count: turnStartCount,
          input: turnStartInput,
          totalInput: turnStartTotalInput,
          cacheRead: turnStartCacheRead,
          cacheWrite: turnStartCacheWrite,
          hitRate: turnStartTotalInput > 0 ? turnStartCacheRead / turnStartTotalInput : null,
          missMax: turnStartMissMax,
          missSum: turnStartMissSum,
        }
      : null,
    firstRequest: firstReq
      ? {
          totalInput: firstReq.totalInput,
          input: firstReq.input,
          cacheRead: firstReq.cacheRead,
          cacheWrite: firstReq.cacheWrite,
          miss: firstReq.miss,
        }
      : null,
  };
}

export interface SessionAnalysis extends SessionStats {
  file: string;
  /** The parsed per-request records backing the stats (used by the text report). */
  requests: SessionRequest[];
}

// ── Path resolution ───────────────────────────────────────────────────────

/** Collect the sorted `*.jsonl` files directly inside a `.pi-sessions` directory. */
function collectPiSessionDirFiles(piDir: string, out: string[]): void {
  let files: string[];
  try {
    files = readdirSync(piDir).filter((f) => f.endsWith('.jsonl')).sort();
  } catch {
    return;
  }
  for (const f of files) out.push(join(piDir, f));
}

/**
 * Recursively collect directories named `.pi-sessions` under `dir` and return
 * their `*.jsonl` files. Symlinks are skipped (a looped directory symlink
 * would otherwise recurse until the stack overflows).
 */
function collectPiSessionFiles(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(dir, name);
    let isDir = false;
    try {
      // lstat: never follow symlinks — directory loops must not recurse.
      const st = lstatSync(full);
      isDir = st.isDirectory() && !st.isSymbolicLink();
    } catch {
      continue;
    }
    if (!isDir) continue;
    if (name === '.pi-sessions') {
      collectPiSessionDirFiles(full, out);
    } else {
      collectPiSessionFiles(full, out);
    }
  }
}

/**
 * Resolve CLI input paths (session/workspace directories, `.pi-sessions`
 * directories themselves, or direct .jsonl files) into session files.
 * Returns resolved, deduplicated, sorted absolute paths.
 */
export function resolveSessionFiles(paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    if (!existsSync(p)) {
      throw new Error(`路径不存在: ${p}`);
    }
    const st = statSync(p);
    if (st.isDirectory()) {
      if (basename(p) === '.pi-sessions') {
        // The .pi-sessions directory itself was passed directly.
        collectPiSessionDirFiles(p, out);
        continue;
      }
      const piDir = join(p, '.pi-sessions');
      let piDirExists = false;
      try {
        piDirExists = statSync(piDir).isDirectory();
      } catch {
        piDirExists = false;
      }
      if (piDirExists) {
        collectPiSessionDirFiles(piDir, out);
      } else {
        collectPiSessionFiles(p, out);
      }
    } else if (p.endsWith('.jsonl')) {
      out.push(p);
    } else {
      throw new Error(`不是 .jsonl 文件也不是目录: ${p}`);
    }
  }
  return [...new Set(out.map((f) => resolve(f)))].sort();
}

// ── Group aggregation & formatting ────────────────────────────────────────

/** Read + analyze one session file. Throws when the file cannot be read. */
export function analyzeSessionFile(file: string): SessionAnalysis {
  const content = readFileSync(file, 'utf-8');
  const requests = parseSessionRequests(content);
  return { file, requests, ...analyzeRequests(requests) };
}

/** Totals across a group of session analyses (used for plain totals and --compare groups). */
export interface GroupTotals extends Omit<SessionStats, 'firstRequest'> {
  sessionCount: number;
  /** Sessions with requests whose provider never reported cache usage. */
  unreportedSessionCount: number;
  /** Sessions with requests whose provider reported cache usage. */
  reportedSessionCount: number;
  /** Representative first request: the first request of the group's first session. */
  firstRequest: { file: string } & NonNullable<SessionStats['firstRequest']> | null;
}

export function groupTotals(sessions: SessionAnalysis[]): GroupTotals {
  const totals = { input: 0, totalInput: 0, output: 0, cacheRead: 0, cacheWrite: 0, miss: 0 };
  let requestCount = 0;
  let cacheReported = false;
  let turnStartCount = 0;
  let turnStartInput = 0;
  let turnStartTotalInput = 0;
  let turnStartCacheRead = 0;
  let turnStartCacheWrite = 0;
  let turnStartMissMax = 0;
  let turnStartMissSum = 0;
  const ordered = [...sessions].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const first = ordered.find((s) => s.firstRequest !== null) ?? null;

  // Reported-sessions-only accumulators: in a mixed group (some providers
  // report cache usage, some never do) the hit rates must be computed over
  // the reporting subset only — unreported sessions would drag the
  // denominator down and fake a lower hit rate.
  let reportedSessionCount = 0;
  let unreportedSessionCount = 0;
  let reportedTotalInput = 0;
  let reportedCacheRead = 0;
  let reportedTurnStartTotalInput = 0;
  let reportedTurnStartCacheRead = 0;

  for (const s of sessions) {
    requestCount += s.requestCount;
    totals.input += s.totals.input;
    totals.totalInput += s.totals.totalInput;
    totals.output += s.totals.output;
    totals.cacheRead += s.totals.cacheRead;
    totals.cacheWrite += s.totals.cacheWrite;
    totals.miss += s.totals.miss;
    if (s.cacheReported) cacheReported = true;
    if (s.requestCount > 0 && s.cacheReported) {
      reportedSessionCount += 1;
      reportedTotalInput += s.totals.totalInput;
      reportedCacheRead += s.totals.cacheRead;
      if (s.turnStart) {
        reportedTurnStartTotalInput += s.turnStart.totalInput;
        reportedTurnStartCacheRead += s.turnStart.cacheRead;
      }
    } else if (s.requestCount > 0 && !s.cacheReported) {
      unreportedSessionCount += 1;
    }
    if (s.turnStart) {
      turnStartCount += s.turnStart.count;
      turnStartInput += s.turnStart.input;
      turnStartTotalInput += s.turnStart.totalInput;
      turnStartCacheRead += s.turnStart.cacheRead;
      turnStartCacheWrite += s.turnStart.cacheWrite;
      turnStartMissMax = Math.max(turnStartMissMax, s.turnStart.missMax);
      turnStartMissSum += s.turnStart.missSum;
    }
  }

  const mixedReported = reportedSessionCount > 0 && unreportedSessionCount > 0;

  return {
    sessionCount: sessions.length,
    requestCount,
    totals,
    aggregateHitRate: mixedReported
      ? reportedTotalInput > 0
        ? reportedCacheRead / reportedTotalInput
        : null
      : totals.totalInput > 0
        ? totals.cacheRead / totals.totalInput
        : null,
    cacheReported,
    unreportedSessionCount,
    reportedSessionCount,
    turnStart: turnStartCount > 0
      ? {
          count: turnStartCount,
          input: turnStartInput,
          totalInput: turnStartTotalInput,
          cacheRead: turnStartCacheRead,
          cacheWrite: turnStartCacheWrite,
          hitRate: mixedReported
            ? reportedTurnStartTotalInput > 0
              ? reportedTurnStartCacheRead / reportedTurnStartTotalInput
              : null
            : turnStartTotalInput > 0
              ? turnStartCacheRead / turnStartTotalInput
              : null,
          missMax: turnStartMissMax,
          missSum: turnStartMissSum,
        }
      : null,
    firstRequest: first?.firstRequest ? { file: first.file, ...first.firstRequest } : null,
  };
}

const pct = (rate: number | null): string =>
  rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`;

const FORMULA_NOTE =
  '口径: 总输入 = input + cacheRead + cacheWrite（pi-ai 的 input 已不含缓存部分）; 未命中 = input + cacheWrite; 命中率 = ΣcacheRead/Σ总输入';
const FIRST_REQUEST_NOTE = '首次请求的总输入，对话内容极少时可近似视为固定开销';
const NOT_REPORTED_NOTE = '服务商未上报缓存用量（无法测量）';

/** Format one session's text block (numbers only — never conversation content). */
export function formatSessionReport(analysis: SessionAnalysis): string {
  const lines: string[] = [];
  lines.push(`── ${basename(analysis.file)} ──`);
  if (analysis.requestCount === 0) {
    lines.push('  （无带用量记录的助手请求）');
    return lines.join('\n');
  }

  lines.push('  #    轮   总输入      命中    未命中     输出');
  const requests = analysis.requests;
  requests.forEach((r, i) => {
    lines.push(
      `  ${String(i + 1).padStart(2)}   ${r.isTurnStart ? '●' : '·'}   ` +
      `${String(r.totalInput).padStart(8)}  ${String(r.cacheRead).padStart(8)}  ` +
      `${String(r.miss).padStart(8)}  ${String(r.output).padStart(8)}`
    );
  });

  if (analysis.cacheReported) {
    lines.push(
      `  聚合: 总输入 ${analysis.totals.totalInput}, 命中 ${analysis.totals.cacheRead} (${pct(analysis.aggregateHitRate)}), 未命中 ${analysis.totals.miss} tokens`
    );
  } else {
    lines.push(`  聚合: 总输入 ${analysis.totals.totalInput}, 未命中 ${analysis.totals.miss} tokens`);
    lines.push(`  ⚠ ${NOT_REPORTED_NOTE}：该会话所有请求 cacheRead=0 且 cacheWrite=0，不给出缓存命中率结论。`);
  }
  if (analysis.turnStart) {
    // Raw hit/total numbers are measured; the RATE is only a valid conclusion
    // when the provider actually reports cache usage.
    const rateText = analysis.cacheReported ? pct(analysis.turnStart.hitRate) : '无法测量';
    lines.push(
      `  轮次起点: ${analysis.turnStart.count} 个, 命中率 ${rateText} ` +
      `(命中 ${analysis.turnStart.cacheRead}/${analysis.turnStart.totalInput}), 未命中最大 ${analysis.turnStart.missMax}, 未命中合计 ${analysis.turnStart.missSum}`
    );
  } else {
    lines.push('  轮次起点: 无');
  }
  if (analysis.firstRequest) {
    lines.push(
      `  首次请求: 总输入 ${analysis.firstRequest.totalInput} (命中 ${analysis.firstRequest.cacheRead}, 未命中 ${analysis.firstRequest.miss}) —— ${FIRST_REQUEST_NOTE}`
    );
  }
  return lines.join('\n');
}

export interface ReportResult {
  sessions: SessionAnalysis[];
  totals: GroupTotals;
}

/** Format the plain (single-state) text report. */
export function formatReport(result: ReportResult): string {
  const lines: string[] = [];
  lines.push(`上下文用量报告（${result.sessions.length} 个会话文件）`);
  for (const s of result.sessions) {
    lines.push(formatSessionReport(s));
  }
  const t = result.totals;
  lines.push('── 汇总 ──');
  lines.push(
    `  文件 ${t.sessionCount}, 请求 ${t.requestCount}, 总输入 ${t.totals.totalInput}, 命中合计 ${t.totals.cacheRead}, 未命中合计 ${t.totals.miss} tokens`
  );
  if (t.requestCount === 0) {
    // No requests at all — "unreported" would wrongly imply we measured
    // something; there is simply nothing to measure.
    lines.push('  聚合命中率: 无请求');
  } else if (t.cacheReported) {
    lines.push(`  聚合命中率 ${pct(t.aggregateHitRate)}`);
  } else {
    lines.push(`  聚合命中率: ${NOT_REPORTED_NOTE}`);
  }
  if (t.turnStart) {
    const turnRateText = t.cacheReported ? pct(t.turnStart.hitRate) : '无法测量';
    lines.push(
      `  轮次起点: ${t.turnStart.count} 个, 命中率 ${turnRateText}, 未命中最大 ${t.turnStart.missMax}, 未命中合计 ${t.turnStart.missSum}`
    );
  } else {
    lines.push('  轮次起点: 无');
  }
  if (t.firstRequest) {
    lines.push(
      `  首次请求: 总输入 ${t.firstRequest.totalInput} (命中 ${t.firstRequest.cacheRead}, 未命中 ${t.firstRequest.miss}) —— ${FIRST_REQUEST_NOTE}`
    );
  }
  if (t.reportedSessionCount > 0 && t.unreportedSessionCount > 0) {
    lines.push(
      `  ⚠ 组内有 ${t.unreportedSessionCount} 个会话未上报缓存用量，命中率仅按已上报的 ${t.reportedSessionCount} 个会话统计`
    );
  }
  lines.push(`  ${FORMULA_NOTE}`);
  return lines.join('\n');
}

/** Format the two-state side-by-side comparison. */
export function formatCompare(off: GroupTotals, on: GroupTotals): string {
  const cell = (v: string, width: number) => v.padEnd(width);
  const lines: string[] = [];
  lines.push('两态对比（关闭 vs 开启）');
  lines.push(`  ${cell('指标', 18)}${cell('关闭', 16)}${cell('开启', 16)}`);
  const row = (label: string, offV: string, onV: string) =>
    lines.push(`  ${cell(label, 18)}${cell(offV, 16)}${cell(onV, 16)}`);
  const rateCell = (t: GroupTotals) =>
    t.requestCount === 0 ? 'n/a' : t.cacheReported ? pct(t.aggregateHitRate) : '无法测量';
  const turnRateCell = (t: GroupTotals) => {
    if (t.requestCount === 0) return 'n/a';
    if (!t.turnStart) return '无';
    return t.cacheReported && t.turnStart.hitRate !== null ? pct(t.turnStart.hitRate) : '无法测量';
  };
  row('文件数', String(off.sessionCount), String(on.sessionCount));
  row('请求数', String(off.requestCount), String(on.requestCount));
  row('总输入合计', String(off.totals.totalInput), String(on.totals.totalInput));
  row('缓存命中合计', String(off.totals.cacheRead), String(on.totals.cacheRead));
  row('未命中合计', String(off.totals.miss), String(on.totals.miss));
  row('聚合命中率', rateCell(off), rateCell(on));
  row('轮次起点命中率', turnRateCell(off), turnRateCell(on));
  row('轮次起点未命中最大', String(off.turnStart?.missMax ?? 0), String(on.turnStart?.missMax ?? 0));
  row('轮次起点未命中合计', String(off.turnStart?.missSum ?? 0), String(on.turnStart?.missSum ?? 0));
  row('首次请求总输入', String(off.firstRequest?.totalInput ?? 'n/a'), String(on.firstRequest?.totalInput ?? 'n/a'));
  if ((off.requestCount > 0 && !off.cacheReported) || (on.requestCount > 0 && !on.cacheReported)) {
    lines.push(`  ⚠ ${NOT_REPORTED_NOTE}的组不给命中率结论。`);
  }
  if (off.reportedSessionCount > 0 && off.unreportedSessionCount > 0) {
    lines.push(
      `  ⚠ 关闭态组内有 ${off.unreportedSessionCount} 个会话未上报缓存用量，命中率仅按已上报的 ${off.reportedSessionCount} 个会话统计`
    );
  }
  if (on.reportedSessionCount > 0 && on.unreportedSessionCount > 0) {
    lines.push(
      `  ⚠ 开启态组内有 ${on.unreportedSessionCount} 个会话未上报缓存用量，命中率仅按已上报的 ${on.reportedSessionCount} 个会话统计`
    );
  }
  lines.push(`  ${FORMULA_NOTE}`);
  return lines.join('\n');
}

// ── --capture: request-body composition ───────────────────────────────────

export interface CaptureAnalysis {
  requestCount: number;
  unparsedLines: number;
  chars: { tools: number; system: number; skillDiscovery: number; history: number; total: number };
  percent: { tools: number; system: number; skillDiscovery: number; history: number };
}

/** Matches both legacy `<native_skill_discovery>` and POO-350 `<skill_catalog>` blocks. */
const SKILL_BLOCK_RE = /<native_skill_discovery>[\s\S]*?<\/native_skill_discovery>|<skill_catalog>[\s\S]*?<\/skill_catalog>/g;

/**
 * Character-equivalent text of a message content (string or list of protocol
 * parts) across all three protocols. Covers plain text parts, Anthropic
 * `thinking` blocks, `tool_result` content (recursively — string or array),
 * and `tool_use` blocks (tool name + serialized input; the block's output
 * lives in the paired tool_result). Only sizes are ever reported upstream.
 */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let text = '';
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const p = part as { text?: unknown; thinking?: unknown; type?: unknown; content?: unknown; name?: unknown; input?: unknown };
      if (typeof p.text === 'string') {
        text += p.text;
        continue;
      }
      if (typeof p.thinking === 'string') {
        text += p.thinking; // Anthropic thinking block
        continue;
      }
      if (p.type === 'tool_result' && p.content !== undefined) {
        text += messageText(p.content);
        continue;
      }
      if (p.type === 'tool_use') {
        const name = typeof p.name === 'string' ? p.name : '';
        const input = p.input !== undefined ? JSON.stringify(p.input) : '';
        text += name + input;
        continue;
      }
    }
    return text;
  }
  return '';
}

/**
 * True when a parsed JSON body looks like an LLM request rather than an
 * unrelated JSON POST (admin/MCP/OAuth endpoints also appear in interceptor
 * logs). A `model` string or any of the usual request-body shapes counts.
 */
function looksLikeLlmRequestBody(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const o = parsed as Record<string, unknown>;
  if (typeof o.model === 'string') return true;
  return (
    Array.isArray(o.messages) ||
    Array.isArray(o.tools) ||
    typeof o.system === 'string' ||
    Array.isArray(o.system) ||
    typeof o.instructions === 'string'
  );
}

/** Extract request bodies from a curl-formatted interceptor log (one `-d '{...}'` line per request). */
export function parseCaptureBodies(logText: string): { bodies: Record<string, unknown>[]; unparsedLines: number } {
  const bodies: Record<string, unknown>[] = [];
  let unparsedLines = 0;
  for (const rawLine of logText.split('\n')) {
    const line = rawLine.trimEnd();
    const start = line.indexOf(`-d '{`);
    if (start === -1) continue;
    // Body starts at the `{` after `-d '`; the shell closing quote is the LAST
    // `'` on the line (the body itself only ever contains escaped `'\''`).
    let body = line.slice(start + 4);
    body = body.replace(/\s*\\\s*$/, '');
    const closingQuote = body.lastIndexOf(`'`);
    if (closingQuote !== -1) body = body.slice(0, closingQuote);
    // Shell single-quote escaping: `'\''` inside the body is a literal `'`.
    body = body.split(`'\\''`).join(`'`);
    try {
      const parsed = JSON.parse(body) as unknown;
      // Non-LLM JSON POSTs are silently ignored — they are neither request
      // bodies nor parse failures, so they must not inflate either count.
      if (looksLikeLlmRequestBody(parsed)) bodies.push(parsed as Record<string, unknown>);
    } catch {
      unparsedLines += 1;
    }
  }
  return { bodies, unparsedLines };
}

/** Classify request-body characters into the four buckets. Never returns content. */
export function analyzeCaptureBodies(bodies: Record<string, unknown>[]): CaptureAnalysis {
  const chars = { tools: 0, system: 0, skillDiscovery: 0, history: 0, total: 0 };
  for (const body of bodies) {
    // Tool definitions count as their serialized JSON size.
    if (Array.isArray(body.tools)) {
      for (const tool of body.tools) chars.tools += JSON.stringify(tool).length;
    }
    // Anthropic top-level `system` (string or block array), OpenAI Responses
    // `instructions`, and OpenAI Completions `role: 'system' | 'developer'`
    // messages all land in the system bucket.
    const texts: Array<{ role: string; text: string }> = [];
    if (typeof body.system === 'string' || Array.isArray(body.system)) {
      texts.push({ role: 'system', text: messageText(body.system) });
    }
    if (typeof body.instructions === 'string') {
      texts.push({ role: 'system', text: body.instructions });
    }
    if (Array.isArray(body.messages)) {
      for (const msg of body.messages as Array<{ role?: unknown; content?: unknown; reasoning_content?: unknown; tool_calls?: unknown }>) {
        if (!msg || typeof msg !== 'object') continue;
        const role = typeof msg.role === 'string' ? msg.role : 'unknown';
        let text = messageText(msg.content);
        if (typeof msg.reasoning_content === 'string') text += msg.reasoning_content;
        texts.push({ role, text });
        // OpenAI Completions tool calls: counted by their serialized JSON size.
        if (Array.isArray(msg.tool_calls)) {
          for (const tc of msg.tool_calls) chars.history += JSON.stringify(tc).length;
        }
      }
    }
    if (Array.isArray(body.input)) {
      for (const item of body.input as Array<{ role?: unknown; content?: unknown; output?: unknown; type?: unknown; name?: unknown; arguments?: unknown }>) {
        if (!item || typeof item !== 'object') continue;
        const role = typeof item.role === 'string' ? item.role : 'unknown';
        const text = item.content !== undefined ? messageText(item.content) : messageText(item.output);
        if (text) texts.push({ role, text });
        // OpenAI Responses function_call items (and any item carrying
        // name/arguments): counted as tool name + arguments string.
        const itemType = typeof item.type === 'string' ? item.type : undefined;
        if (itemType === 'function_call' || item.name !== undefined || item.arguments !== undefined) {
          const name = typeof item.name === 'string' ? item.name : '';
          const args =
            typeof item.arguments === 'string'
              ? item.arguments
              : item.arguments !== undefined
                ? JSON.stringify(item.arguments)
                : '';
          chars.history += (name + args).length;
        }
      }
    }
    for (const { role, text } of texts) {
      for (const match of text.match(SKILL_BLOCK_RE) ?? []) {
        chars.skillDiscovery += match.length;
      }
      const rest = text.replace(SKILL_BLOCK_RE, '');
      if (role === 'system' || role === 'developer') chars.system += rest.length;
      else chars.history += rest.length;
    }
  }
  chars.total = chars.tools + chars.system + chars.skillDiscovery + chars.history;
  const percent = (n: number) => (chars.total > 0 ? (n / chars.total) * 100 : 0);
  return {
    requestCount: bodies.length,
    unparsedLines: 0,
    chars,
    percent: {
      tools: percent(chars.tools),
      system: percent(chars.system),
      skillDiscovery: percent(chars.skillDiscovery),
      history: percent(chars.history),
    },
  };
}

/** Parse + analyze an interceptor log in one step. */
export function analyzeCaptureLog(logText: string): CaptureAnalysis {
  const { bodies, unparsedLines } = parseCaptureBodies(logText);
  const analysis = analyzeCaptureBodies(bodies);
  analysis.unparsedLines = unparsedLines;
  return analysis;
}

export function formatCapture(analysis: CaptureAnalysis): string {
  const lines: string[] = [];
  lines.push(`请求体构成（--capture，${analysis.requestCount} 个请求${analysis.unparsedLines > 0 ? `，${analysis.unparsedLines} 行解析失败` : ''}）`);
  lines.push('  类别              字符数      占比');
  const row = (label: string, n: number, p: number) =>
    lines.push(`  ${label.padEnd(16)}  ${String(n).padEnd(10)}${p.toFixed(1)}%`);
  row('工具定义', analysis.chars.tools, analysis.percent.tools);
  row('系统提示词', analysis.chars.system, analysis.percent.system);
  row('技能目录/发现块', analysis.chars.skillDiscovery, analysis.percent.skillDiscovery);
  row('历史', analysis.chars.history, analysis.percent.history);
  lines.push(`  合计 ${analysis.chars.total}`);
  return lines.join('\n');
}

// ── --events: compaction events + the next request's usage (POO-568 A4) ───

/** Usage of the FIRST assistant request after an event (file order). */
export interface NextRequestUsage {
  totalInput: number;
  cacheRead: number;
  miss: number;
  output: number;
}

export interface CompactionEventRow {
  kind: 'envelope' | 'microcompact' | 'compaction' | 'manual';
  /** Entry timestamp (ISO string) when the entry carries one. */
  at?: string;
  /** Machine tokens + paths only — never conversation content.
   *  TEXT-TABLE form: the path is truncated at 240 chars here. */
  detail: string;
  /**
   * POO-568 review P2-7: the STRUCTURED event payload for --json — original
   * values with FULL paths (the 240-char truncation stays only in the text
   * `detail`). Present for every row.
   */
  data:
    | { kind: 'envelope'; toolName: string; bytes: number | null; estTokens: number | null; path: string }
    | { kind: 'microcompact'; clearedToolCallIds: string[]; files: string[]; tokensSaved: number | null }
    | { kind: 'compaction'; tokensBefore: number | null }
    | { kind: 'manual' };
  /** The next assistant request after the event; null when none follows.
   *  For a real compaction this is the FIRST REAL REQUEST AFTER the
   *  compaction (its input reflects the COMPACTED context) — the summary
   *  request runs BEFORE the compaction entry lands, so it is never the
   *  pairing. Informative for reconciliation. */
  nextRequest: NextRequestUsage | null;
}

interface PendingCompactionEvent {
  kind: CompactionEventRow['kind'];
  at?: string;
  detail: string;
  data: CompactionEventRow['data'];
}

const boundToken = (value: unknown, max: number): string =>
  typeof value === 'string' && value.trim() ? value.slice(0, max) : '?';
const boundNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * Parse the POO-568 compaction trail from one session jsonl body:
 * `polo.compaction-event` custom entries (envelope saves, microcompact
 * clears) and real `compaction` entries, each paired with the usage of the
 * FIRST assistant request that follows it (CEV-06 对账: the token delta and
 * cache behaviour of the request after the event). Order = file line order.
 */
export function parseCompactionEvents(content: string): CompactionEventRow[] {
  const rows: CompactionEventRow[] = [];
  let pending: PendingCompactionEvent[] = [];
  const flushWith = (usage: NextRequestUsage | null): void => {
    for (const p of pending) rows.push({ ...p, nextRequest: usage });
    pending = [];
  };

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue; // tolerate torn/foreign lines
    }
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as {
      type?: unknown;
      timestamp?: unknown;
      customType?: unknown;
      data?: unknown;
      tokensBefore?: unknown;
      message?: { role?: unknown; usage?: Record<string, unknown> };
    };
    const at = typeof record.timestamp === 'string' ? record.timestamp : undefined;

    if (record.type === 'custom' && record.customType === 'polo.compaction-event') {
      const data = record.data as Record<string, unknown> | undefined;
      const kind = data?.kind;
      if (kind === 'envelope') {
        const bytes = boundNumber(data?.bytes);
        const estTokens = boundNumber(data?.estTokens);
        pending.push({
          kind: 'envelope',
          at,
          // P2-7: text-table detail keeps the 240-char path truncation; the
          // structured payload carries the FULL original path for --json.
          detail:
            `envelope tool=${boundToken(data?.toolName, 40)}` +
            ` bytes=${bytes ?? '?'} estTokens=${estTokens ?? '?'}` +
            ` path=${boundToken(data?.path, 240)}`,
          data: {
            kind: 'envelope',
            toolName: typeof data?.toolName === 'string' ? data.toolName : '',
            bytes,
            estTokens,
            path: typeof data?.path === 'string' ? data.path : '',
          },
        });
      } else if (kind === 'microcompact') {
        const clearedToolCallIds = Array.isArray(data?.clearedToolCallIds)
          ? (data!.clearedToolCallIds as unknown[]).map(String)
          : [];
        const files = Array.isArray(data?.files) ? (data!.files as unknown[]).map(String) : [];
        const tokensSaved = boundNumber(data?.tokensSaved);
        pending.push({
          kind: 'microcompact',
          at,
          detail:
            `microcompact cleared=${data && Array.isArray(data.clearedToolCallIds) ? data.clearedToolCallIds.length : '?'}` +
            ` tokensSaved=${tokensSaved ?? '?'}` +
            ` files=${data && Array.isArray(data.files) ? data.files.length : '?'}`,
          data: { kind: 'microcompact', clearedToolCallIds, files, tokensSaved },
        });
      } else if (kind === 'manual') {
        // POO-569 B4 review P1-5 shape (appendCompactionEvent { kind: 'manual'
        // }): a manual /compact COMPLETED — the loop breaker's streak reset
        // point. Round-3 P2-8: the reconciliation table shows it instead of
        // dropping it, so a reset between rapid refills is visible when
        // reading a trail.
        pending.push({
          kind: 'manual',
          at,
          detail: 'manual compact (loop-breaker streak reset)',
          data: { kind: 'manual' },
        });
      }
      continue;
    }
    if (record.type === 'compaction') {
      pending.push({
        kind: 'compaction',
        at,
        detail: `compaction tokensBefore=${boundNumber(record.tokensBefore) ?? '?'}`,
        data: { kind: 'compaction', tokensBefore: boundNumber(record.tokensBefore) },
      });
      continue;
    }
    if (record.type === 'message' && record.message?.role === 'assistant') {
      // P2-7: skip aborted/error assistant placeholders when pairing — the
      // SAME口径 as the SDK's getAssistantUsage (compaction.js:85-93). Their
      // all-zero-usage form is caught below, but a provider reporting usage
      // on a failed/aborted request must not pair either.
      const stopReason = (record.message as { stopReason?: unknown } | undefined)?.stopReason;
      if (stopReason === 'aborted' || stopReason === 'error') continue;
      const usage = record.message.usage;
      if (!usage || typeof usage !== 'object' || typeof usage.input !== 'number') continue;
      const input = usage.input;
      const cacheRead = typeof usage.cacheRead === 'number' ? usage.cacheRead : 0;
      const cacheWrite = typeof usage.cacheWrite === 'number' ? usage.cacheWrite : 0;
      const output = typeof usage.output === 'number' ? usage.output : 0;
      if (input + cacheRead + cacheWrite === 0 && output === 0) continue;
      flushWith({ totalInput: input + cacheRead + cacheWrite, cacheRead, miss: input + cacheWrite, output });
    }
  }
  flushWith(null);
  return rows;
}

export interface SessionCompactionEvents {
  file: string;
  rows: CompactionEventRow[];
}

/** Format one session's event table (events + the paired next-request usage). */
export function formatSessionCompactionEvents(events: SessionCompactionEvents): string {
  const lines: string[] = [];
  lines.push(`── ${basename(events.file)} ──`);
  if (events.rows.length === 0) {
    lines.push('  （无压缩事件）');
    return lines.join('\n');
  }
  events.rows.forEach((row, i) => {
    lines.push(`  ${String(i + 1).padStart(2)}${row.at ? ` [${row.at}]` : ''} ${row.detail}`);
    lines.push(
      row.nextRequest
        ? `     下一请求: 总输入 ${row.nextRequest.totalInput}, 命中 ${row.nextRequest.cacheRead}, 未命中 ${row.nextRequest.miss}, 输出 ${row.nextRequest.output}`
        : '     下一请求: 无（事件后无带用量的请求）',
    );
  });
  return lines.join('\n');
}

/** Analyze the compaction trail of resolved session files (in file order). */
export function analyzeCompactionEvents(files: string[]): SessionCompactionEvents[] {
  return files.map((file) => ({ file, rows: parseCompactionEvents(readFileSync(file, 'utf-8')) }));
}

// ── CLI ───────────────────────────────────────────────────────────────────

export interface CliArgs {
  paths: string[];
  json: boolean;
  /** Each occurrence of --compare contributes one (off, on) pair. */
  comparePairs: Array<{ off: string; on: string }>;
  capture?: string;
  /** POO-568 A4: also print the compaction-event reconciliation table. */
  events: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { paths: [], json: false, comparePairs: [], events: false };
  const requireValue = (flag: string, value: string | undefined): string => {
    // A missing value or one swallowed from the next flag (`-` prefix) is an
    // invocation error — fail loudly instead of silently mis-pairing paths.
    if (value === undefined || value.startsWith('-')) {
      throw new Error(`${flag} 需要一个不以 - 开头的路径参数`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') {
      args.json = true;
    } else if (arg === '--capture') {
      args.capture = requireValue('--capture', argv[++i]);
    } else if (arg === '--events') {
      args.events = true;
    } else if (arg === '--compare') {
      const off = requireValue('--compare (关闭态路径)', argv[++i]);
      const on = requireValue('--compare (开启态路径)', argv[++i]);
      args.comparePairs.push({ off, on });
    } else if (arg === '--help' || arg === '-h') {
      args.json = false;
      args.paths.push(''); // marker; main() prints usage
      break;
    } else {
      args.paths.push(arg);
    }
  }
  const positional = args.paths.filter((p) => p !== '');
  if (args.comparePairs.length > 0 && (positional.length > 0 || args.capture || args.events)) {
    throw new Error('--compare 不能与位置 <路径> 参数、--capture 或 --events 混用：对比模式只接受 --compare <关闭态路径> <开启态路径>（可重复多对）');
  }
  // P2-7: --events pairs events with the FOLLOWING request's usage — that
  // pairing reads session jsonl files. Capture-only mode (no <路径>) has no
  // session files, so the events section would be silently dropped; fail
  // loudly instead.
  if (args.events && args.capture && positional.length === 0) {
    throw new Error('--events 与 --capture 同用时需要至少一个位置 <路径> 参数：事件对账读取会话 .jsonl 文件，仅 --capture（无路径）时没有可配对的会话文件');
  }
  return args;
}

function printUsage(): string {
  return [
    '用法: bun scripts/context-budget/report.ts <路径...> [选项]',
    '  <路径>: 会话目录、工作区目录或 .jsonl 文件（目录递归找 .pi-sessions/*.jsonl）',
    '  --json                     输出机器可读 JSON',
    '  --events                   压缩事件对账：信封/瘦身/压缩事件与其后第一个请求的用量并排输出（可与其他选项并用）',
    '  --compare <关闭态> <开启态> 两态对比（可重复给出多对路径，按关闭/开启两组汇总并排输出）',
    '  --capture <interceptor.log> 解析请求体，输出工具定义/系统提示词/技能目录/历史的字符占比（可单独使用或与 <路径> 并用）',
  ].join('\n');
}

/** Resolve input paths, analyze every session file, and aggregate the group totals. */
export function analyzePathsIntoReport(paths: string[]): ReportResult {
  const files = resolveSessionFiles(paths);
  if (files.length === 0) throw new Error('给定路径下没有找到 .pi-sessions/*.jsonl 文件');
  const sessions = files.map(analyzeSessionFile);
  return { sessions, totals: groupTotals(sessions) };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  if (args.paths.includes('')) {
    console.log(printUsage());
    return 0;
  }

  if (args.comparePairs.length > 0) {
    const offFiles: string[] = [];
    const onFiles: string[] = [];
    for (const pair of args.comparePairs) {
      const files = resolveSessionFiles([pair.off]);
      const pairOnFiles = resolveSessionFiles([pair.on]);
      if (files.length === 0) throw new Error(`关闭态路径下没有找到 .pi-sessions/*.jsonl: ${pair.off}`);
      if (pairOnFiles.length === 0) throw new Error(`开启态路径下没有找到 .pi-sessions/*.jsonl: ${pair.on}`);
      offFiles.push(...files);
      onFiles.push(...pairOnFiles);
    }
    // Multiple --compare pairs fold into the two groups; overlapping paths
    // (same file reachable through several pairs/dirs) count exactly once.
    const offSessions = [...new Set(offFiles)].map(analyzeSessionFile);
    const onSessions = [...new Set(onFiles)].map(analyzeSessionFile);
    const off = groupTotals(offSessions);
    const on = groupTotals(onSessions);
    if (args.json) {
      console.log(JSON.stringify({ compare: { off, on } }, null, 2));
    } else {
      console.log(formatCompare(off, on));
    }
    return 0;
  }

  if (args.capture && args.paths.length === 0) {
    const logText = readFileSync(args.capture, 'utf-8');
    const analysis = analyzeCaptureLog(logText);
    if (args.json) {
      console.log(JSON.stringify({ capture: analysis }, null, 2));
    } else {
      console.log(formatCapture(analysis));
    }
    return 0;
  }

  if (args.paths.length === 0) {
    console.log(printUsage());
    return 1;
  }

  const report = analyzePathsIntoReport(args.paths);
  const capture = args.capture ? analyzeCaptureLog(readFileSync(args.capture, 'utf-8')) : undefined;
  // POO-568 A4: the compaction-event reconciliation table rides on the same
  // resolved files as the standard report (needs paths; --compare excludes it).
  const events = args.events ? analyzeCompactionEvents(resolveSessionFiles(args.paths)) : undefined;
  if (args.json) {
    console.log(JSON.stringify(capture || events ? { ...report, ...(capture ? { capture } : {}), ...(events ? { events } : {}) } : report, null, 2));
  } else {
    console.log(formatReport(report));
    if (capture) {
      console.log('');
      console.log(formatCapture(capture));
    }
    if (events) {
      console.log('');
      console.log('压缩事件对账（事件 → 其后第一个请求的用量）');
      for (const sessionEvents of events) {
        console.log(formatSessionCompactionEvents(sessionEvents));
      }
    }
  }
  return 0;
}

if (import.meta.main) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
