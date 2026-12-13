#!/usr/bin/env bun
/**
 * Context budget report (POO-351 U1) — read-only usage analyzer for Pi sessions.
 *
 * Reads `.pi-sessions/*.jsonl` conversation logs (each assistant entry carries
 * `message.usage = { input, output, cacheRead, cacheWrite, totalTokens, cost }`)
 * and reports, per request and per session:
 *
 *   - input / cache-hit / cache-miss (`input - cacheRead`) / output tokens
 *   - per-user-turn start hit rate (first assistant request after each `role ===
 *     'user'` message), plus the max and total miss at turn starts
 *   - session aggregate hit rate (ΣcacheRead / Σinput) and the miss token total
 *   - the first request's input (with near-zero conversation content this
 *     approximates the fixed per-request overhead) — no fabricated numbers
 *   - providers that never report cache usage (every request has
 *     `cacheRead === 0 && cacheWrite === 0`) are flagged `cacheReported: false`
 *     and the text output says so instead of presenting a hit-rate conclusion
 *
 * Optional `--capture <interceptor.log>` parses curl-formatted request bodies
 * and reports the character share of tool definitions, system prompt,
 * `<native_skill_discovery>` blocks, and conversation history. Only character
 * counts are printed — never log content.
 *
 * Usage:
 *   bun scripts/context-budget/report.ts <path>... [--json]
 *   bun scripts/context-budget/report.ts --compare <off-path> <on-path> [--json]
 *   bun scripts/context-budget/report.ts <path> --capture <interceptor.log> [--json]
 *
 * `<path>` may be a session directory, a workspace directory, or a `.jsonl`
 * file. Directories are searched recursively for `.pi-sessions/*.jsonl`.
 *
 * Pure helpers are exported for tests; the CLI entry is guarded by
 * `import.meta.main`.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, basename } from 'path';

// ── Session usage parsing ─────────────────────────────────────────────────

/** Usage fields of one assistant request. */
export interface SessionRequest {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** `input - cacheRead`, clamped at 0. */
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
    requests.push({
      input,
      output,
      cacheRead,
      cacheWrite,
      miss: Math.max(0, input - cacheRead),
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
  totals: { input: number; output: number; cacheRead: number; cacheWrite: number; miss: number };
  /** ΣcacheRead / Σinput; null when there are no requests. */
  aggregateHitRate: number | null;
  /**
   * False when EVERY request has cacheRead === 0 && cacheWrite === 0 — the
   * provider does not report cache usage, so no hit-rate conclusion is valid.
   */
  cacheReported: boolean;
  /**
   * Requests where cacheRead > input. Some providers exclude cached tokens
   * from `input` on some rows, which makes ΣcacheRead/Σinput exceed 100%;
   * the rate then cannot be read as a hit rate (the miss totals stay valid).
   */
  cacheOverreadCount: number;
  /** Turn-start rollup; null when the session has no turn-start requests. */
  turnStart: {
    count: number;
    input: number;
    cacheRead: number;
    hitRate: number;
    missMax: number;
    missSum: number;
  } | null;
  firstRequest: { input: number; cacheRead: number } | null;
}

export function analyzeRequests(requests: SessionRequest[]): SessionStats {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, miss: 0 };
  let turnStartCount = 0;
  let turnStartInput = 0;
  let turnStartCacheRead = 0;
  let turnStartMissMax = 0;
  let turnStartMissSum = 0;
  let cacheReported = false;
  let cacheOverreadCount = 0;

  for (const r of requests) {
    totals.input += r.input;
    totals.output += r.output;
    totals.cacheRead += r.cacheRead;
    totals.cacheWrite += r.cacheWrite;
    totals.miss += r.miss;
    if (r.cacheRead !== 0 || r.cacheWrite !== 0) cacheReported = true;
    if (r.cacheRead > r.input) cacheOverreadCount += 1;
    if (r.isTurnStart) {
      turnStartCount += 1;
      turnStartInput += r.input;
      turnStartCacheRead += r.cacheRead;
      turnStartMissMax = Math.max(turnStartMissMax, r.miss);
      turnStartMissSum += r.miss;
    }
  }

  return {
    requestCount: requests.length,
    totals,
    aggregateHitRate: requests.length > 0 ? totals.cacheRead / totals.input : null,
    cacheReported,
    cacheOverreadCount,
    turnStart: turnStartCount > 0
      ? {
          count: turnStartCount,
          input: turnStartInput,
          cacheRead: turnStartCacheRead,
          hitRate: turnStartInput > 0 ? turnStartCacheRead / turnStartInput : null,
          missMax: turnStartMissMax,
          missSum: turnStartMissSum,
        }
      : null,
    firstRequest: requests.length > 0
      ? { input: requests[0]!.input, cacheRead: requests[0]!.cacheRead }
      : null,
  };
}

export interface SessionAnalysis extends SessionStats {
  file: string;
  /** The parsed per-request records backing the stats (used by the text report). */
  requests: SessionRequest[];
}

// ── Path resolution ───────────────────────────────────────────────────────

/** Recursively collect directories named `.pi-sessions` under `dir` and return their `*.jsonl` files. */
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
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    if (name === '.pi-sessions') {
      const files = readdirSync(full).filter((f) => f.endsWith('.jsonl')).sort();
      for (const f of files) out.push(join(full, f));
    } else {
      collectPiSessionFiles(full, out);
    }
  }
}

/** Resolve CLI input paths (session/workspace directories or direct .jsonl files) into session files. */
export function resolveSessionFiles(paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    if (!existsSync(p)) {
      throw new Error(`路径不存在: ${p}`);
    }
    const st = statSync(p);
    if (st.isDirectory()) {
      const piDir = join(p, '.pi-sessions');
      if (existsSync(piDir)) {
        const files = readdirSync(piDir).filter((f) => f.endsWith('.jsonl')).sort();
        for (const f of files) out.push(join(piDir, f));
      } else {
        collectPiSessionFiles(p, out);
      }
    } else if (p.endsWith('.jsonl')) {
      out.push(p);
    } else {
      throw new Error(`不是 .jsonl 文件也不是目录: ${p}`);
    }
  }
  return [...new Set(out)];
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
  /** Representative first request: the first request of the group's first session. */
  firstRequest: { file: string; input: number; cacheRead: number } | null;
}

export function groupTotals(sessions: SessionAnalysis[]): GroupTotals {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, miss: 0 };
  let requestCount = 0;
  let cacheReported = false;
  let cacheOverreadCount = 0;
  let turnStartCount = 0;
  let turnStartInput = 0;
  let turnStartCacheRead = 0;
  let turnStartMissMax = 0;
  let turnStartMissSum = 0;
  const ordered = [...sessions].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const first = ordered.find((s) => s.firstRequest !== null) ?? null;

  for (const s of sessions) {
    requestCount += s.requestCount;
    totals.input += s.totals.input;
    totals.output += s.totals.output;
    totals.cacheRead += s.totals.cacheRead;
    totals.cacheWrite += s.totals.cacheWrite;
    totals.miss += s.totals.miss;
    if (s.cacheReported) cacheReported = true;
    cacheOverreadCount += s.cacheOverreadCount;
    if (s.turnStart) {
      turnStartCount += s.turnStart.count;
      turnStartInput += s.turnStart.input;
      turnStartCacheRead += s.turnStart.cacheRead;
      turnStartMissMax = Math.max(turnStartMissMax, s.turnStart.missMax);
      turnStartMissSum += s.turnStart.missSum;
    }
  }

  return {
    sessionCount: sessions.length,
    requestCount,
    totals,
    aggregateHitRate: requestCount > 0 ? totals.cacheRead / totals.input : null,
    cacheReported,
    cacheOverreadCount,
    turnStart: turnStartCount > 0
      ? {
          count: turnStartCount,
          input: turnStartInput,
          cacheRead: turnStartCacheRead,
          hitRate: turnStartInput > 0 ? turnStartCacheRead / turnStartInput : null,
          missMax: turnStartMissMax,
          missSum: turnStartMissSum,
        }
      : null,
    firstRequest: first?.firstRequest ? { file: first.file, input: first.firstRequest.input, cacheRead: first.firstRequest.cacheRead } : null,
  };
}

const pct = (rate: number | null): string =>
  rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`;

const FIRST_REQUEST_NOTE = '首次请求输入，对话内容极少时可近似视为固定开销';
const NOT_REPORTED_NOTE = '服务商未上报缓存用量（无法测量）';
const OVERREAD_NOTE =
  '部分请求 cacheRead 大于 input（服务商把缓存命中 token 未计入 input），ΣcacheRead/Σinput 会大于 100%，不能作为命中率解读；未命中绝对值仍按 input−cacheRead 统计';

/** Format one session's text block (numbers only — never conversation content). */
export function formatSessionReport(analysis: SessionAnalysis): string {
  const lines: string[] = [];
  lines.push(`── ${basename(analysis.file)} ──`);
  if (analysis.requestCount === 0) {
    lines.push('  （无带用量记录的助手请求）');
    return lines.join('\n');
  }

  lines.push('  #    轮  输入     命中     未命中   输出');
  const requests = analysis.requests;
  requests.forEach((r, i) => {
    lines.push(
      `  ${String(i + 1).padStart(2)}   ${r.isTurnStart ? '●' : '·'}   ` +
      `${String(r.input).padStart(7)}  ${String(r.cacheRead).padStart(7)}  ` +
      `${String(r.miss).padStart(7)}  ${String(r.output).padStart(7)}`
    );
  });

  if (analysis.cacheReported) {
    lines.push(
      `  聚合: 输入 ${analysis.totals.input}, 命中 ${analysis.totals.cacheRead} (${pct(analysis.aggregateHitRate)}), 未命中 ${analysis.totals.miss} tokens`
    );
    if (analysis.cacheOverreadCount > 0) {
      lines.push(`  ⚠ ${OVERREAD_NOTE}（${analysis.cacheOverreadCount} 个请求）。`);
    }
  } else {
    lines.push(`  聚合: 输入 ${analysis.totals.input}, 未命中 ${analysis.totals.miss} tokens`);
    lines.push(`  ⚠ ${NOT_REPORTED_NOTE}：该会话所有请求 cacheRead=0 且 cacheWrite=0，不给出缓存命中率结论。`);
  }
  if (analysis.turnStart) {
    // Raw hit/total numbers are measured; the RATE is only a valid conclusion
    // when the provider actually reports cache usage.
    const rateText = analysis.cacheReported ? pct(analysis.turnStart.hitRate) : '无法测量';
    lines.push(
      `  轮次起点: ${analysis.turnStart.count} 个, 命中率 ${rateText} ` +
      `(命中 ${analysis.turnStart.cacheRead}/${analysis.turnStart.input}), 未命中最大 ${analysis.turnStart.missMax}, 未命中合计 ${analysis.turnStart.missSum}`
    );
  } else {
    lines.push('  轮次起点: 无');
  }
  if (analysis.firstRequest) {
    lines.push(
      `  首次请求: 输入 ${analysis.firstRequest.input}, 缓存命中 ${analysis.firstRequest.cacheRead} —— ${FIRST_REQUEST_NOTE}`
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
    `  文件 ${t.sessionCount}, 请求 ${t.requestCount}, 输入合计 ${t.totals.input}, 命中合计 ${t.totals.cacheRead}, 未命中合计 ${t.totals.miss} tokens`
  );
  if (t.cacheReported) {
    lines.push(`  聚合命中率 ${pct(t.aggregateHitRate)}`);
    if (t.cacheOverreadCount > 0) {
      lines.push(`  ⚠ ${OVERREAD_NOTE}（${t.cacheOverreadCount} 个请求）。`);
    }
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
    lines.push(`  首次请求: 输入 ${t.firstRequest.input}, 缓存命中 ${t.firstRequest.cacheRead} —— ${FIRST_REQUEST_NOTE}`);
  }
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
  const rateCell = (t: GroupTotals) => (t.cacheReported ? pct(t.aggregateHitRate) : '无法测量');
  const turnRateCell = (t: GroupTotals) =>
    t.turnStart ? (t.cacheReported && t.turnStart.hitRate !== null ? pct(t.turnStart.hitRate) : '无法测量') : '无';
  row('文件数', String(off.sessionCount), String(on.sessionCount));
  row('请求数', String(off.requestCount), String(on.requestCount));
  row('输入合计', String(off.totals.input), String(on.totals.input));
  row('缓存命中合计', String(off.totals.cacheRead), String(on.totals.cacheRead));
  row('未命中合计', String(off.totals.miss), String(on.totals.miss));
  row('聚合命中率', rateCell(off), rateCell(on));
  row('轮次起点命中率', turnRateCell(off), turnRateCell(on));
  row('轮次起点未命中最大', String(off.turnStart?.missMax ?? 0), String(on.turnStart?.missMax ?? 0));
  row('轮次起点未命中合计', String(off.turnStart?.missSum ?? 0), String(on.turnStart?.missSum ?? 0));
  row('首次请求输入', String(off.firstRequest?.input ?? 'n/a'), String(on.firstRequest?.input ?? 'n/a'));
  if (!off.cacheReported || !on.cacheReported) {
    lines.push(`  ⚠ ${NOT_REPORTED_NOTE}的组不给命中率结论。`);
  }
  if (off.cacheOverreadCount + on.cacheOverreadCount > 0) {
    lines.push(`  ⚠ ${OVERREAD_NOTE}（关闭 ${off.cacheOverreadCount} / 开启 ${on.cacheOverreadCount} 个请求）。`);
  }
  return lines.join('\n');
}

// ── --capture: request-body composition ───────────────────────────────────

export interface CaptureAnalysis {
  requestCount: number;
  unparsedLines: number;
  chars: { tools: number; system: number; skillDiscovery: number; history: number; total: number };
  percent: { tools: number; system: number; skillDiscovery: number; history: number };
}

const SKILL_BLOCK_RE = /<native_skill_discovery>[\s\S]*?<\/native_skill_discovery>/g;

/** Join the text fields of a message content (string or list of parts). */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .join('');
  }
  return '';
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
      bodies.push(JSON.parse(body) as Record<string, unknown>);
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
    // Anthropic-style top-level system string and OpenAI-style system messages
    // both land in the system bucket.
    const texts: Array<{ role: string; text: string }> = [];
    if (typeof body.system === 'string') texts.push({ role: 'system', text: body.system });
    if (Array.isArray(body.messages)) {
      for (const msg of body.messages as Array<{ role?: unknown; content?: unknown }>) {
        if (!msg || typeof msg !== 'object') continue;
        texts.push({ role: typeof msg.role === 'string' ? msg.role : 'unknown', text: messageText(msg.content) });
      }
    }
    for (const { role, text } of texts) {
      for (const match of text.match(SKILL_BLOCK_RE) ?? []) {
        chars.skillDiscovery += match.length;
      }
      const rest = text.replace(SKILL_BLOCK_RE, '');
      if (role === 'system') chars.system += rest.length;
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
  row('技能发现块', analysis.chars.skillDiscovery, analysis.percent.skillDiscovery);
  row('历史', analysis.chars.history, analysis.percent.history);
  lines.push(`  合计 ${analysis.chars.total}`);
  return lines.join('\n');
}

// ── CLI ───────────────────────────────────────────────────────────────────

export interface CliArgs {
  paths: string[];
  json: boolean;
  /** Each occurrence of --compare contributes one (off, on) pair. */
  comparePairs: Array<{ off: string; on: string }>;
  capture?: string;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { paths: [], json: false, comparePairs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') {
      args.json = true;
    } else if (arg === '--capture') {
      const value = argv[++i];
      if (!value) throw new Error('--capture 需要一个 interceptor.log 路径');
      args.capture = value;
    } else if (arg === '--compare') {
      const off = argv[++i];
      const on = argv[++i];
      if (!off || !on) throw new Error('--compare 需要“关闭态路径 开启态路径”两个路径');
      args.comparePairs.push({ off, on });
    } else if (arg === '--help' || arg === '-h') {
      args.json = false;
      args.paths.push(''); // marker; main() prints usage
      break;
    } else {
      args.paths.push(arg);
    }
  }
  return args;
}

function printUsage(): string {
  return [
    '用法: bun scripts/context-budget/report.ts <路径...> [选项]',
    '  <路径>: 会话目录、工作区目录或 .jsonl 文件（目录递归找 .pi-sessions/*.jsonl）',
    '  --json                     输出机器可读 JSON',
    '  --compare <关闭态> <开启态> 两态对比（可重复给出多对路径，按关闭/开启两组汇总并排输出）',
    '  --capture <interceptor.log> 解析请求体，输出工具定义/系统提示词/技能发现块/历史的字符占比',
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
    const groups = args.comparePairs.map((pair) => {
      const files = resolveSessionFiles([pair.off]);
      const onFiles = resolveSessionFiles([pair.on]);
      if (files.length === 0) throw new Error(`关闭态路径下没有找到 .pi-sessions/*.jsonl: ${pair.off}`);
      if (onFiles.length === 0) throw new Error(`开启态路径下没有找到 .pi-sessions/*.jsonl: ${pair.on}`);
      const sessions = files.map(analyzeSessionFile);
      const onSessions = onFiles.map(analyzeSessionFile);
      return { off: groupTotals(sessions), on: groupTotals(onSessions), sessions, onSessions };
    });
    // Multiple --compare pairs fold into the two groups.
    const offSessions = groups.flatMap((g) => g.sessions);
    const onSessions = groups.flatMap((g) => g.onSessions);
    const off = groupTotals(offSessions);
    const on = groupTotals(onSessions);
    if (args.json) {
      console.log(JSON.stringify({ compare: { off, on } }, null, 2));
    } else {
      console.log(formatCompare(off, on));
    }
    return 0;
  }

  if (args.capture) {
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
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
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
