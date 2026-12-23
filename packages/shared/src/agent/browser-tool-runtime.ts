import type {
  BrowserConsoleArgs,
  BrowserDownloadsArgs,
  BrowserLifecycleActionResult,
  BrowserNetworkArgs,
  BrowserPaneFns,
  BrowserScreenshotRegionArgs,
  BrowserWaitArgs,
} from './browser-tools.ts';
import type { BrowserFastDeciderFn } from './browser-fast-decider.ts';
// POO-400: the act branch chooses which authorization request to carry
// ('auto' vs 'confirm'); perform() re-derives the verdict from its own facts.
import { ACT_AUTO_EXECUTE_VERBS, agreementBlock } from './browser-agreement-policy.ts';

export interface BrowserCommandImage {
  data: string;
  mimeType: 'image/png' | 'image/jpeg';
  sizeBytes: number;
}

export interface BrowserCommandResult {
  output: string;
  appendReleaseHint: boolean;
  image?: BrowserCommandImage;
  /**
   * POO-286 U6: set only when `screenshot --save <path.png>` succeeded — the
   * saver wrote the PNG into the session working directory. In batch mode the
   * LAST saved result wins.
   */
  saved?: BrowserScreenshotSavedInfo;
}

export interface BrowserScreenshotSavedInfo {
  /** Working-directory-relative path (what the model references). */
  relativePath: string;
  absolutePath: string;
  bytes: number;
  /** Viewport at capture time (addendum B2: CSS size + PNG-derived DPR); absent when unavailable. */
  viewport?: { width: number; height: number; dpr: number } | null;
  /** Addendum B2: set when the CSS viewport and the PNG pixel size disagree. */
  viewportNote?: 'css-mismatch';
}

/**
 * POO-286 U6: optional session callback that persists a screenshot into the
 * session working directory (strict path boundary + atomic write live in the
 * saver, not here). Missing while `--save` is used → the command fails with an
 * explicit error; there is no fallback write location.
 */
export type SaveScreenshotFn = (
  rawPath: string,
  image: { data: Buffer; mimeType: 'image/png' },
) => Promise<{ path: string; absolutePath: string; bytes: number }>;

interface BrowserPageMetrics {
  url: string;
  title: string;
  viewportWidth: number;
  viewportHeight: number;
  documentWidth: number;
  documentHeight: number;
  scrollX: number;
  scrollY: number;
  maxScrollX: number;
  maxScrollY: number;
  activeElementTag?: string;
  activeElementRole?: string;
  activeElementId?: string;
  activeElementName?: string;
}

export function getBrowserToolHelp(): string {
  return [
    'browser_tool command help',
    '',
    'Usage:',
    '  --help',
    '  open [--foreground|-f]                         fresh active chat uses sidebar; preserves hidden/popup choice',
    '                                                --foreground explicitly restores the existing presentation',
    '  navigate <url>',
    '  snapshot',
    '  find <query>                                   search elements by keyword (matches role, name, value)',
    '  read [@eN]                                     read-only visible text of the page (or one element); never asks — prefer it over evaluate for reading long content',
    '  act <sub-step>                                run one sub-step; auto-executes only when both fast models agree, the target has no dangerous word and Admin enabled it; otherwise asks the user or returns guidance',
    '  suggest <sub-step>                             ask the fast decider to locate a planned sub-step (read-only suggestion)',
    '  click <ref> [none|navigation|network-idle] [timeoutMs]',
    '  click-at <x> <y>                               click at pixel coordinates (canvas elements)',
    '  drag <x1> <y1> <x2> <y2>                      drag from (x1,y1) to (x2,y2)',
    '  fill <ref> <value>',
    '  type <text>                                    type into focused element (no ref needed)',
    '  select <ref> <value> [--assert-text <text>] [--assert-value <value>] [--timeout <ms>]',
    '  upload <ref> <path> [path2...]                 attach local file(s) to a file input',
    '  set-clipboard <text>                           write text to page clipboard',
    '  get-clipboard                                  read clipboard text content',
    '  paste <text>                                   set clipboard + trigger Ctrl/Cmd+V',
    '  screenshot [--annotated|-a] [--png] [--save <path.png>]',
    '                                                 capture screenshot (JPEG default, --png for lossless);',
    '                                                 --save writes a PNG into the session working directory',
    '                                                 and returns the saved path plus the viewport',
    '                                                 screenshots only help when your current model can view images; otherwise rely on snapshot and find',
    '  screenshot-region <x> <y> <width> <height> [--png]',
    '  screenshot-region --ref <@eN> [--padding <px>] [--png]',
    '  screenshot-region --selector <css-selector> [--padding <px>] [--png]',
    '  console [limit] [level]',
    '  window-resize <width> <height>',
    '  network [limit] [status]',
    '  wait <selector|text|url|network-idle> <value?> [timeoutMs]',
    '  key <key> [modifiers]',
    '  downloads [list|wait] [limit|timeoutMs]',
    '  scroll <up|down|left|right> [amount]',
    '  back',
    '  forward',
    '  evaluate <expression>',
    '  focus [windowId]                               explicitly restore existing browser presentation (no new window)',
    '  windows',
    '  release [windowId|all]                         dismiss agent overlay (user keeps browsing)',
    '  close [windowId]                               close & destroy the browser window',
    '  hide [windowId]                                keep state hidden; focus or open --foreground restores',
    '',
    'Batching (string mode, semicolon-separated, stops after navigation commands):',
    '  fill @e1 user@example.com; fill @e2 password123; click @e3',
    '',
    'String-mode evaluate: everything after "evaluate" is passed to the page',
    '  verbatim as the script (no quote parsing, no semicolon splitting).',
    '  Scripts containing quotes should prefer array mode:',
    '  evaluate location.href + ";" + document.title',
    '',
    'Array mode (JSON array input, no batch splitting/tokenization):',
    '  ["evaluate", "var x = 1; var y = 2; x + y"]',
    '  ["paste", "Name\\tAge\\nAlice\\t30"]',
    '',
    'Examples:',
    '  navigate https://example.com',
    '  click @e12',
    '  read @e3',
    '  click-at 350 200',
    '  drag 100 200 300 400',
    '  fill @e5 user@example.com',
    '  type Hello World',
    '  upload @e3 /path/to/file.pdf',
    '  set-clipboard Name\\tAge\\nAlice\\t30',
    '  get-clipboard',
    '  paste Name\\tAge\\nAlice\\t30',
    '  scroll down 800',
    '  evaluate location.href',
    '  screenshot --annotated',
    '  screenshot --png',
    '  screenshot --save shots/page.png',
    '  screenshot-region --ref @e9 --padding 12',
    '  screenshot-region --selector div[data-testid="chart"]',
    '  console 100 warn',
    '  window-resize 1280 720',
    '  network 50 failed',
    '  wait network-idle 8000',
    '  key Enter',
    '  downloads wait 15000',
    '  focus',
    '  focus browser-1',
    '  windows',
  ].join('\n');
}

function formatNodeLine(
  node: {
    ref: string;
    role: string;
    name: string;
    value?: string;
    description?: string;
    focused?: boolean;
    checked?: boolean;
    disabled?: boolean;
  },
  options?: { includeState?: boolean },
): string {
  let line = `  ${node.ref} [${node.role}] "${node.name}"`;
  if (node.value !== undefined) line += ` value="${node.value}"`;
  if (options?.includeState !== false) {
    if (node.focused) line += ' (focused)';
    if (node.checked) line += ' (checked)';
    if (node.disabled) line += ' (disabled)';
  }
  if (node.description) line += ` — ${node.description}`;
  return line;
}

/**
 * Single-keyword score of one snapshot node — the weights `find` has always
 * used: name 3, role 2, value 1, description 1. Shared by `find` (ALL query
 * keywords must hit) and the POO-400 prefilter (ANY keyword may hit).
 */
function scoreNodeForKeyword(
  node: Parameters<typeof formatNodeLine>[0],
  keyword: string,
): number {
  let score = 0;
  if ((node.name ?? '').toLowerCase().includes(keyword)) score += 3;
  if ((node.role ?? '').toLowerCase().includes(keyword)) score += 2;
  if ((node.value ?? '').toLowerCase().includes(keyword)) score += 1;
  if ((node.description ?? '').toLowerCase().includes(keyword)) score += 1;
  return score;
}

/** POO-400 rule 11: sub-step keywords for the local prefilter. NFKC-normalize
 *  and lowercase, split on non letter/number characters (Unicode \p{L}\p{N},
 *  review G4: this keeps kana, hangul and cyrillic sub-steps usable). Han,
 *  kana and hangul runs are not space-separated in those writing systems, so
 *  each consecutive CJK segment of length >= 2 contributes ALL adjacent
 *  bigrams (bigrams survive word-boundary drift); a single Han char is
 *  dropped only when it is a stopword; other alphabetic words and digit runs
 *  must be at least two characters to survive. */
const PREFILTER_CJK_STOPWORDS = new Set(['的', '了', '在', '是', '把', '被', '和', '与', '或', '请', '帮', '点', '这', '那', '个', '一', '去', '到', '上', '下', '里', '中']);

function extractSubstepKeywords(substep: string): string[] {
  const normalized = substep.normalize('NFKC').toLowerCase();
  const keywords: string[] = [];
  for (const run of normalized.split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    // CJK scripts keep their own segments inside a mixed run; the fallback
    // class explicitly excludes them so latin/digit parts still split off.
    for (const seg of (run.match(/\p{Script=Han}+|\p{Script=Hiragana}+|\p{Script=Katakana}+|\p{Script=Hangul}+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? [])) {
      if (/^\p{Script=Han}+$/u.test(seg)) {
        if (seg.length >= 2) {
          for (let i = 0; i + 1 < seg.length; i++) keywords.push(seg.slice(i, i + 2));
        } else if (!PREFILTER_CJK_STOPWORDS.has(seg)) {
          keywords.push(seg);
        }
      } else if (/^\p{Script=Hiragana}+$|^\p{Script=Katakana}+$|^\p{Script=Hangul}+$/u.test(seg)) {
        if (seg.length >= 2) {
          for (let i = 0; i + 1 < seg.length; i++) keywords.push(seg.slice(i, i + 2));
        } else {
          keywords.push(seg);
        }
      } else if (seg.length >= 2) {
        keywords.push(seg);
      }
    }
  }
  return keywords;
}

/** POO-400 rule 11: the local prefilter for `act`/`suggest` on snapshots above
 *  the fast layer's 120-element budget. Any keyword hit qualifies a node; the
 *  `find` weights score it; stable score-descending order; at most 120
 *  candidates. Returns [] when the sub-step matches nothing (guidance case). */
function selectPrefilteredNodes(
  snapshot: { nodes: Array<Parameters<typeof formatNodeLine>[0]> },
  substep: string,
): Array<Parameters<typeof formatNodeLine>[0]> {
  const keywords = extractSubstepKeywords(substep);
  if (keywords.length === 0) return [];
  const scored: Array<{ node: Parameters<typeof formatNodeLine>[0]; score: number }> = [];
  for (const node of snapshot.nodes) {
    let score = 0;
    for (const kw of keywords) {
      const hit = scoreNodeForKeyword(node, kw);
      if (hit > 0) score += hit;
    }
    if (score > 0) scored.push({ node, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 120).map((entry) => entry.node);
}

/** POO-400 rule 12: the managed switch is off (or unreadable) — the fast
 *  models were not called and the assistant plans the command itself. */
function browserAutomaticOffGuidance(): string {
  return [
    'Browser automatic execution is off; the fast models were not called. Nothing was executed.',
    'Plan the command yourself and dispatch it directly (find <keyword>, then click @eN). On external pages, actions that need confirmation show a confirmation card to the user.',
  ].join('\n');
}

/** POO-400 rule 5: report the missing agreement and every path outcome
 *  honestly so the main model can replan and dispatch directly. */
function noTwoModelAgreementOutput(pathLines: string[]): string {
  return [
    'No two-model agreement; nothing was executed.',
    'Paths:',
    ...pathLines,
    'Plan the command yourself and dispatch it directly (find <keyword>, then click @eN). On external pages, actions that need confirmation show a confirmation card to the user.',
  ].join('\n');
}

/**
 * Format an accessibility snapshot into the text representation used by the
 * `snapshot` command output and the fast-decider prompt (single source).
 */
export function formatSnapshotText(snapshot: {
  url: string;
  title: string;
  nodes: Array<Parameters<typeof formatNodeLine>[0]>;
}): string[] {
  const roles = new Map<string, number>();
  let focusedRef: string | null = null;
  let disabledCount = 0;
  for (const node of snapshot.nodes) {
    roles.set(node.role, (roles.get(node.role) ?? 0) + 1);
    if (node.focused && !focusedRef) focusedRef = node.ref;
    if (node.disabled) disabledCount += 1;
  }

  const roleSummary = Array.from(roles.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([role, count]) => `${role}:${count}`)
    .join(', ');

  const lines: string[] = [
    `URL: ${snapshot.url}`,
    `Title: ${snapshot.title}`,
    `Elements: ${snapshot.nodes.length}${roleSummary ? ` (${roleSummary})` : ''}`,
    `Focused ref: ${focusedRef ?? 'none'}, disabled: ${disabledCount}`,
    '',
    `Elements (${snapshot.nodes.length}):`,
  ];
  for (const node of snapshot.nodes) {
    lines.push(formatNodeLine(node));
  }
  return lines;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function formatPercent(numerator: number, denominator: number): string {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return '0.0%';
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

function shortText(text: string, max = 160): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max - 1)}…`;
}

function statusBucket(status: number): '2xx' | '3xx' | '4xx' | '5xx' | 'other' {
  if (status >= 200 && status < 300) return '2xx';
  if (status >= 300 && status < 400) return '3xx';
  if (status >= 400 && status < 500) return '4xx';
  if (status >= 500 && status < 600) return '5xx';
  return 'other';
}

async function safeEvaluate<T>(fns: BrowserPaneFns, expression: string): Promise<T | null> {
  try {
    const value = await fns.evaluate(expression);
    return value as T;
  } catch {
    return null;
  }
}

async function getPageMetrics(fns: BrowserPaneFns): Promise<BrowserPageMetrics | null> {
  return safeEvaluate<BrowserPageMetrics>(
    fns,
    `(() => {
      const doc = document.documentElement;
      const body = document.body;
      const scrollWidth = Math.max(doc?.scrollWidth || 0, body?.scrollWidth || 0, window.innerWidth || 0);
      const scrollHeight = Math.max(doc?.scrollHeight || 0, body?.scrollHeight || 0, window.innerHeight || 0);
      const viewportWidth = window.innerWidth || 0;
      const viewportHeight = window.innerHeight || 0;
      const scrollX = window.scrollX || window.pageXOffset || 0;
      const scrollY = window.scrollY || window.pageYOffset || 0;
      const active = document.activeElement;
      return {
        url: window.location.href,
        title: document.title || '',
        viewportWidth,
        viewportHeight,
        documentWidth: scrollWidth,
        documentHeight: scrollHeight,
        scrollX,
        scrollY,
        maxScrollX: Math.max(0, scrollWidth - viewportWidth),
        maxScrollY: Math.max(0, scrollHeight - viewportHeight),
        activeElementTag: active?.tagName?.toLowerCase() || '',
        activeElementRole: active?.getAttribute?.('role') || '',
        activeElementId: active?.id || '',
        activeElementName: active?.getAttribute?.('name') || active?.getAttribute?.('aria-label') || active?.textContent?.trim?.().slice(0, 80) || '',
      };
    })()`
  );
}

function describeActive(metrics: BrowserPageMetrics | null): string {
  if (!metrics) return 'unknown';
  const tag = metrics.activeElementTag || 'unknown';
  const id = metrics.activeElementId ? `#${metrics.activeElementId}` : '';
  const role = metrics.activeElementRole ? ` role=${metrics.activeElementRole}` : '';
  const name = metrics.activeElementName ? ` "${shortText(metrics.activeElementName, 60)}"` : '';
  return `${tag}${id}${role}${name}`;
}

const ACTIONABLE_AX_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'option',
  'slider',
  'spinbutton',
  'listbox',
]);

function countActionableNodes(nodes: Array<{ role: string; disabled?: boolean }>): number {
  return nodes.filter((node) => ACTIONABLE_AX_ROLES.has((node.role || '').toLowerCase()) && !node.disabled).length;
}

function summarizeWindows(windows: Awaited<ReturnType<BrowserPaneFns['listWindows']>>): string {
  const visible = windows.filter((w) => w.isVisible).length;
  const locked = windows.filter((w) => !!w.boundSessionId).length;
  const withOverlay = windows.filter((w) => !!w.agentControlActive).length;
  return `total=${windows.length}, visible=${visible}, locked=${locked}, overlays=${withOverlay}`;
}

function getOpenVisibilitySettleTimeoutMs(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override)) {
    return Math.max(100, override);
  }
  const envValue = Number(process.env.POLO_AI_BROWSER_OPEN_SETTLE_TIMEOUT_MS);
  if (Number.isFinite(envValue) && envValue > 0) {
    return Math.max(100, envValue);
  }
  return 1500;
}

function getOpenVisibilitySettlePollMs(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override)) {
    return Math.max(25, override);
  }
  const envValue = Number(process.env.POLO_AI_BROWSER_OPEN_SETTLE_POLL_MS);
  if (Number.isFinite(envValue) && envValue > 0) {
    return Math.max(25, envValue);
  }
  return 100;
}

async function waitForForegroundOpenVisibility(args: {
  fns: BrowserPaneFns;
  instanceId: string;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<{
  windows: Awaited<ReturnType<BrowserPaneFns['listWindows']>>;
  win: Awaited<ReturnType<BrowserPaneFns['listWindows']>>[number] | undefined;
  settledByWait: boolean;
  usedFocusFallback: boolean;
}> {
  const timeoutMs = getOpenVisibilitySettleTimeoutMs(args.timeoutMs);
  const pollMs = getOpenVisibilitySettlePollMs(args.pollMs);
  const started = Date.now();

  const readWindowState = async () => {
    const windows = await args.fns.listWindows();
    const win = windows.find((w) => w.id === args.instanceId);
    return { windows, win };
  };

  let state = await readWindowState();
  while (Date.now() - started < timeoutMs) {
    if (!state.win || state.win.isVisible) {
      return {
        ...state,
        settledByWait: true,
        usedFocusFallback: false,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    state = await readWindowState();
  }

  let usedFocusFallback = false;
  if (state.win && !state.win.isVisible) {
    try {
      await args.fns.focusWindow(args.instanceId);
      usedFocusFallback = true;
      state = await readWindowState();
    } catch {
      // Keep existing state if focus fallback fails; caller output will surface visibility.
    }
  }

  return {
    ...state,
    settledByWait: false,
    usedFocusFallback,
  };
}

function formatLifecycleResultLine(result: BrowserLifecycleActionResult): string {
  if (result.action === 'noop') {
    return [
      'No window state changed.',
      result.reason ? `Reason: ${result.reason}` : undefined,
      result.requestedInstanceId ? `Requested window: ${result.requestedInstanceId}` : undefined,
    ].filter(Boolean).join(' ');
  }

  const affected = result.affectedIds.length > 0 ? result.affectedIds.join(', ') : 'none';
  const resolved = result.resolvedInstanceId ?? 'none';
  return [
    `Action: ${result.action}`,
    `resolved=${resolved}`,
    `affected=[${affected}]`,
    result.requestedInstanceId ? `requested=${result.requestedInstanceId}` : undefined,
  ].filter(Boolean).join(', ');
}

const NAVIGATION_COMMANDS = new Set([
  'navigate',
  'click',
  'back',
  'forward',
]);

/**
 * POO-286 U6: extract the extension of the final path segment, following
 * `path.extname` semantics (a leading dot is a hidden-file prefix, not an
 * extension). Used to enforce that `--save` targets are `.png` (or
 * extension-less, in which case `.png` is appended).
 */
function getScreenshotSaveExtension(rawPath: string): string {
  const segments = rawPath.split(/[\\/]/);
  const basename = segments[segments.length - 1] ?? '';
  const dotIndex = basename.lastIndexOf('.');
  if (dotIndex <= 0) return '';
  return basename.slice(dotIndex);
}

/**
 * POO-286 U6: parse the `screenshot --save <path.png>` option. The value must
 * immediately follow the flag (the tokenizer resolves quotes); it may not be
 * repeated or combined with `--annotated`/`-a`; a missing extension gets
 * `.png` appended and any other extension is rejected. All other unknown
 * flags keep being silently ignored (`parts.includes` style), unchanged.
 * Returns the raw path with `.png` ensured, or undefined when `--save` is
 * absent.
 */
function parseScreenshotSavePath(parts: readonly string[]): string | undefined {
  let rawPath: string | undefined;
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.startsWith('--save=')) {
      // `--save=path.png` as one token would otherwise be silently ignored and
      // the screenshot would never reach disk (review P3).
      throw new Error('--save=<path> is not supported. Separate the flag and the path with a space: --save <path.png>.');
    }
    if (part !== '--save') continue;
    if (rawPath !== undefined) {
      throw new Error('--save was given more than once. Use a single --save <path.png>.');
    }
    const value = parts[i + 1];
    if (value === undefined) {
      throw new Error('--save requires a file path. Example: screenshot --save shots/page.png');
    }
    rawPath = value;
    i += 1;
  }
  if (rawPath === undefined) return undefined;

  const annotate = parts.includes('--annotated') || parts.includes('-a');
  if (annotate) {
    throw new Error('--save cannot be combined with --annotated/-a. Annotated screenshots stay in the conversation and are not written to disk.');
  }

  const ext = getScreenshotSaveExtension(rawPath);
  if (ext === '') return `${rawPath}.png`;
  if (ext !== '.png') {
    throw new Error(`--save requires a .png path (got "${rawPath}"). PNG is the only supported screenshot format.`);
  }
  return rawPath;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Addendum B2: read the pixel width/height straight from a PNG header
 * (IHDR: big-endian width at bytes 16–19, height at 20–23). Null for anything
 * that is not a PNG or is truncated before the IHDR fields.
 */
function readPngPixelSize(bytes: Uint8Array): { width: number; height: number } | null {
  const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

/**
 * POO-286 U6: the `image-preview` fence for a screenshot persisted through the
 * session's saver (`--save`). The renderer loads `src` from disk; the bytes
 * never enter the model context.
 */
export function formatScreenshotSavedPreview(saved: Pick<BrowserScreenshotSavedInfo, 'absolutePath'>): string {
  return [
    '',
    '```image-preview',
    JSON.stringify({
      src: saved.absolutePath,
      title: 'Browser Screenshot',
    }, null, 2),
    '```',
  ].join('\n');
}

/**
 * The action menu offered to the fast-decider layer (browser-fast-decider.ts).
 * MUST stay in sync with the commands above in getBrowserToolHelp() — a missing
 * verb makes the fast layer degrade systematically (the `upload` lesson from
 * the POO-113 eval). Covered by a contract test.
 */
export const BROWSER_TOOL_ACTION_MENU: readonly string[] = [
  'click @eN',
  'fill @eN 值',
  'select @eN 值',
  'upload @eN 绝对路径',
  'scroll down|up 像素',
  'key 键名',
  'navigate URL',
  'done',
  'fail: 原因',
];

function decodeEscapes(input: string): string {
  return input.replace(/\\(.)/g, (_match, ch: string) => {
    if (ch === 'n') return '\n';
    if (ch === 't') return '\t';
    if (ch === 'r') return '\r';
    if (ch === '"') return '"';
    if (ch === "'") return "'";
    if (ch === '\\') return '\\';
    return `\\${ch}`;
  });
}

/**
 * POO-378 rule 20: in string mode the whole remainder after `evaluate` is the
 * page script verbatim — it must not be batch-split or quote-tokenized.
 */
const STRING_MODE_EVALUATE_PATTERN = /^evaluate(?:\s+([\s\S]*))?$/i;

/**
 * POO-378 rule 20 compatibility: legacy string-mode usage wrapped the whole
 * evaluate script in one pair of quotes (`evaluate "document.title"`), and the
 * old tokenizer stripped them. When the remainder is exactly one quoted
 * literal — first and last char are the same quote with no unescaped same
 * quote in between — unwrap it (and decode legacy escapes) so those commands
 * keep working. Anything else (`'a' + 'b'`, unquoted scripts) stays verbatim.
 */
function stripOuterQuotedLiteral(input: string): string {
  const first = input[0];
  if (first !== '"' && first !== "'") return input;
  if (input.length < 2 || input[input.length - 1] !== first) return input;
  let escaped = false;
  for (let i = 1; i < input.length - 1; i += 1) {
    const ch = input[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === first) return input;
  }
  return decodeEscapes(input.slice(1, -1));
}

/**
 * POO-378 rule 20: string-mode parts. Only `evaluate` bypasses tokenization —
 * every other command keeps the existing quote-eating tokenizer behavior.
 */
function parseStringCommandParts(input: string): string[] {
  const match = STRING_MODE_EVALUATE_PATTERN.exec(input);
  if (!match) return tokenizeCommand(input);
  return ['evaluate', match[1] === undefined ? '' : stripOuterQuotedLiteral(match[1])];
}

/**
 * Index of the first standalone `evaluate` word outside quotes, or -1.
 * A word boundary (whitespace or end-of-input) after. `;` after the word is
 * excluded so legacy inputs like `evaluate; click @e1` keep splitting (and
 * failing) exactly as before.
 *
 * POO-378 review P2-A: the FRONT boundary accepts only the start of the input
 * or a `;` (whitespace between the two allowed) — evaluate must be the FIRST
 * word of a batch segment. A bare word boundary would turn the standalone
 * word inside `type evaluate the results` or `fill @e1 evaluate` into a
 * script boundary and truncate/execute the text.
 */
function findStandaloneEvaluateIndex(input: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (input.slice(i, i + 8).toLowerCase() !== 'evaluate') continue;
    const next = input[i + 8];
    if (next !== undefined && !/\s/.test(next)) continue;
    if (i > 0) {
      let prev = i - 1;
      while (prev >= 0 && /\s/.test(input[prev]!)) prev -= 1;
      if (prev < 0 || input[prev] !== ';') continue;
    }
    return i;
  }
  return -1;
}

function splitBatchCommands(input: string): string[] {
  // POO-378 rule 20: once a standalone `evaluate` word appears outside quotes,
  // the rest of the input (from that word) is its script and becomes the final
  // batch segment without further splitting. Quotes inside the tail may be
  // unbalanced, so they are never checked.
  const evaluateIndex = findStandaloneEvaluateIndex(input);
  const splittable = evaluateIndex >= 0 ? input.slice(0, evaluateIndex) : input;
  const evaluateTail = evaluateIndex >= 0 ? input.slice(evaluateIndex).trim() : '';

  const commands: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < splittable.length; i += 1) {
    const ch = splittable[i]!;

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }

    if (ch === ';' && !inSingle && !inDouble) {
      const trimmed = current.trim();
      if (trimmed.length > 0) commands.push(trimmed);
      current = '';
      continue;
    }

    current += ch;
  }

  if (escaped) {
    current += '\\';
  }

  if (inSingle || inDouble) {
    throw new Error('Parse error: unclosed quote in browser_tool command.');
  }

  const trimmed = current.trim();
  if (trimmed.length > 0) commands.push(trimmed);

  if (evaluateTail.length > 0) commands.push(evaluateTail);
  return commands;
}

/**
 * POO-378 rule 20: batch-loop stop detection only needs the command verb, so
 * take the first non-whitespace word instead of re-tokenizing (the tokenizer
 * throws on unbalanced quotes in evaluate scripts and would discard the
 * results already collected in the batch).
 */
function firstCommandWord(command: string): string {
  return /^\s*(\S+)/.exec(command)?.[1]?.toLowerCase() ?? '';
}

function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let tokenStarted = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushCurrent = () => {
    if (!tokenStarted) return;
    tokens.push(decodeEscapes(current));
    current = '';
    tokenStarted = false;
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (escaped) {
      current += `\\${ch}`;
      tokenStarted = true;
      escaped = false;
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      tokenStarted = true;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      tokenStarted = true;
      continue;
    }

    if (!inSingle && !inDouble && /\s/.test(ch)) {
      pushCurrent();
      continue;
    }

    current += ch;
    tokenStarted = true;
  }

  if (escaped) {
    current += '\\';
    tokenStarted = true;
  }

  if (inSingle || inDouble) {
    throw new Error('Parse error: unclosed quote in browser_tool command.');
  }

  pushCurrent();
  return tokens;
}

interface ParsedSelectCommand {
  ref: string;
  value: string;
  assertText?: string;
  assertValue?: string;
  timeoutMs: number;
}

interface ParsedSelectTokens {
  value: string;
  assertText?: string;
  assertValue?: string;
  timeoutMs: number;
}

function parseSelectTokens(tokens: string[]): ParsedSelectTokens {
  const valueTokens: string[] = [];
  let assertText: string | undefined;
  let assertValue: string | undefined;
  let timeoutMs = 2000;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '--assert-text') {
      const next = tokens[i + 1];
      if (!next) throw new Error('select --assert-text requires a value. Example: select @e3 CNAME --assert-text Target');
      assertText = next;
      i += 1;
      continue;
    }
    if (token === '--assert-value') {
      const next = tokens[i + 1];
      if (!next) throw new Error('select --assert-value requires a value. Example: select @e3 CNAME --assert-value CNAME');
      assertValue = next;
      i += 1;
      continue;
    }
    if (token === '--timeout') {
      const next = tokens[i + 1];
      if (!next) throw new Error('select --timeout requires milliseconds. Example: select @e3 CNAME --timeout 3000');
      const parsed = Number(next);
      if (Number.isNaN(parsed)) throw new Error(`Invalid select timeout "${next}". Expected a number.`);
      timeoutMs = Math.max(100, parsed);
      i += 1;
      continue;
    }
    valueTokens.push(token);
  }

  return { value: valueTokens.join(' ').trim(), assertText, assertValue, timeoutMs };
}

function parseSelectCommand(parts: string[]): ParsedSelectCommand {
  const ref = parts[1];
  if (!ref) throw new Error('select requires ref and value. Example: select @e3 optionValue');

  const tokens = parseSelectTokens(parts.slice(2));
  if (!tokens.value) throw new Error('select requires ref and value. Example: select @e3 optionValue');

  return { ref, value: tokens.value, assertText: tokens.assertText, assertValue: tokens.assertValue, timeoutMs: tokens.timeoutMs };
}

// ---------------------------------------------------------------------------
// POO-378 review P1-A: authorization-facing parameter views of a command.
// The confirmation card and the danger-word match must read the SAME parsed
// values the dispatch handlers send — no second parser. String-mode tokens and
// array-mode parts share the same layout (both reach executeSingleCommand's
// frozen parts unchanged), so these views are shape-agnostic. They are
// best-effort: a malformed command never throws here; dispatch re-validates.
// ---------------------------------------------------------------------------

/** fill: everything after the ref joined back — the value `fns.fill` receives. */
export function fillInputValue(parts: string[]): string {
  return parts.slice(2).join(' ');
}

/** type / paste: everything after the verb — the text that is typed or pasted. */
export function typedInputText(parts: string[]): string {
  return parts.slice(1).join(' ');
}

/** select: the option tokens after the ref, minus `--assert-*` / `--timeout`
 *  flags — the same token rules as parseSelectCommand without its errors. */
export function selectInputValue(parts: string[]): string {
  try {
    return parseSelectTokens(parts.slice(2)).value;
  } catch {
    return '';
  }
}

/** key: the keystroke as the dispatcher reads it — the key name plus the
 *  single `+`-joined modifier token (parts[2]) split apart. */
export function keyStroke(parts: string[]): { key: string; modifiers: string[] } {
  return { key: parts[1] ?? '', modifiers: parts[2] ? parts[2].split('+') : [] };
}

function includesNormalized(haystack: string | undefined, needle: string): boolean {
  const h = (haystack ?? '').trim().toLowerCase();
  const n = needle.trim().toLowerCase();
  if (!h || !n) return false;
  return h.includes(n);
}

async function verifySelectResult(args: {
  fns: BrowserPaneFns;
  ref: string;
  selectedValue: string;
  assertText?: string;
  assertValue?: string;
  timeoutMs: number;
}): Promise<{
  selectedRefMatched: boolean;
  assertTextMatched: boolean;
  assertValueMatched: boolean;
  elapsedMs: number;
}> {
  const { fns, ref, selectedValue, assertText, assertValue, timeoutMs } = args;
  const started = Date.now();
  const pollMs = 120;

  let selectedRefMatched = false;
  let assertTextMatched = false;
  let assertValueMatched = false;

  while (Date.now() - started <= timeoutMs) {
    const snapshot = await fns.snapshot();
    const selectedNode = snapshot.nodes.find((n) => n.ref === ref);

    selectedRefMatched = !!selectedNode
      && (
        includesNormalized(selectedNode.value, selectedValue)
        || includesNormalized(selectedNode.name, selectedValue)
      );

    if (assertText) {
      assertTextMatched = snapshot.nodes.some((n) =>
        includesNormalized(n.name, assertText)
        || includesNormalized(n.value, assertText)
        || includesNormalized(n.description, assertText)
      );
    } else {
      assertTextMatched = true;
    }

    if (assertValue) {
      const selectedNodeMatches = !!selectedNode
        && (
          includesNormalized(selectedNode.value, assertValue)
          || includesNormalized(selectedNode.name, assertValue)
          || includesNormalized(selectedNode.description, assertValue)
        );

      const anyNodeMatches = snapshot.nodes.some((n) =>
        includesNormalized(n.value, assertValue)
        || includesNormalized(n.name, assertValue)
        || includesNormalized(n.description, assertValue)
      );

      assertValueMatched = selectedNodeMatches || anyNodeMatches;
    } else {
      assertValueMatched = true;
    }

    const strongMatch = selectedRefMatched || assertValueMatched;
    const assertionsOk = assertTextMatched && assertValueMatched;
    if (strongMatch && assertionsOk) {
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  return {
    selectedRefMatched,
    assertTextMatched,
    assertValueMatched,
    elapsedMs: Date.now() - started,
  };
}


export async function executeBrowserToolCommand(args: {
  command: string | string[];
  fns: BrowserPaneFns;
  sessionId: string;
  platform?: NodeJS.Platform;
  /** Lazy resolver for the browser fast decider (session callback). */
  getFastDecider?: () => BrowserFastDeciderFn | undefined;
  authorizationComplete?: boolean;
  automatic?: boolean;
  /** POO-286 U6: persists `screenshot --save` output into the session working directory. */
  saveScreenshot?: SaveScreenshotFn;
  /**
   * POO-286 review R3: pre-resolves a `--save` path against the session
   * working directory boundary BEFORE the capture. When present,
   * `executeScreenshotWithSave` calls it first and a rejection propagates
   * verbatim (`path_outside_working_directory`, …) with NO screenshot taken.
   */
  resolveSavePath?: (savePath: string) => Promise<unknown>;
}): Promise<BrowserCommandResult> {
  // Array mode: no batch splitting, pass directly to single command execution
  if (Array.isArray(args.command)) {
    if (args.command.length === 0) {
      throw new Error('Missing command. Use "--help" to see supported browser_tool commands.');
    }
    return executeSingleCommand(args);
  }

  // String mode: existing behavior unchanged
  const trimmed = args.command.trim();
  if (!trimmed) {
    throw new Error('Missing command. Use "--help" to see supported browser_tool commands.');
  }

  // POO-378 rule 20: the remainder after `evaluate` is the page script
  // verbatim — skip batch splitting entirely, semicolons and all.
  if (STRING_MODE_EVALUATE_PATTERN.test(trimmed)) {
    return executeSingleCommand(args);
  }

  const commands = splitBatchCommands(trimmed);
  if (commands.length > 1) {
    return executeBatchCommands({ ...args, commands });
  }

  return executeSingleCommand(args);
}

async function executeBatchCommands(args: {
  commands: string[];
  fns: BrowserPaneFns;
  sessionId: string;
  platform?: NodeJS.Platform;
  getFastDecider?: () => BrowserFastDeciderFn | undefined;
  authorizationComplete?: boolean;
  automatic?: boolean;
  saveScreenshot?: SaveScreenshotFn;
  resolveSavePath?: (savePath: string) => Promise<unknown>;
}): Promise<BrowserCommandResult> {
  const outputs: string[] = [];
  let lastImage: BrowserCommandImage | undefined;
  let lastSaved: BrowserScreenshotSavedInfo | undefined;
  let appendReleaseHint = false;

  for (let i = 0; i < args.commands.length; i++) {
    const command = args.commands[i]!;
    const result = await executeSingleCommand({ ...args, command });

    outputs.push(result.output);
    if (result.image) lastImage = result.image;
    if (result.saved) lastSaved = result.saved;
    if (result.appendReleaseHint) appendReleaseHint = true;

    const batchCmd = firstCommandWord(command);
    if (batchCmd && NAVIGATION_COMMANDS.has(batchCmd) && i < args.commands.length - 1) {
      outputs.push(`(stopped batch after "${batchCmd}" — page may have changed, re-snapshot before continuing)`);
      break;
    }
  }

  return {
    output: outputs.join('\n'),
    appendReleaseHint,
    image: lastImage,
    saved: lastSaved,
  };
}

async function executeSingleCommand(args: {
  command: string | string[];
  fns: BrowserPaneFns;
  sessionId: string;
  platform?: NodeJS.Platform;
  getFastDecider?: () => BrowserFastDeciderFn | undefined;
  authorizationComplete?: boolean;
  automatic?: boolean;
  /** POO-400: set ONLY by the act branch; perform() re-derives the whole
   *  agreement verdict from its own facts before honoring it. */
  agreement?: 'auto' | 'confirm';
  saveScreenshot?: SaveScreenshotFn;
  resolveSavePath?: (savePath: string) => Promise<unknown>;
}): Promise<BrowserCommandResult> {
  // Array mode: use parts directly, no parsing needed. String mode parses via
  // parseStringCommandParts so an evaluate script stays verbatim (POO-378
  // rule 20) while every other command keeps tokenizing.
  const parts = Array.isArray(args.command)
    ? [...args.command]
    : parseStringCommandParts(args.command.trim());
  const cmd = parts[0]?.toLowerCase();
  if(cmd)parts[0]=cmd;
  Object.freeze(parts); // Tool input cannot change while authorization awaits.


  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    return { output: getBrowserToolHelp(), appendReleaseHint: false };
  }

  const { fns } = args;
  const effects = new Set(['navigate','back','forward','click','click-at','drag','fill','type','paste','select','key','upload','evaluate']);
  if (effects.has(cmd) && !args.authorizationComplete) {
    if (!fns.authorizeCommand) throw new Error('Browser action authorization is unavailable; nothing was executed');
    return fns.authorizeCommand(parts, (facts, lease) => {
      const guarded = {...fns};
      if (fns.executeAuthorizedAction) {
        // POO-477 (承接 POO-292 遗留一): the evaluate COMMAND joins the
        // authorized dispatch so its pre-dispatch review (top-level frame
        // identity, electron side) runs with the SAME inspected facts the
        // authorization decided on. Scoped to the evaluate command on purpose:
        // the runtime's own read probes inside OTHER commands' dispatch
        // callbacks (post-dispatch getPageMetrics and friends) must stay on the
        // plain fns.evaluate — they are not the authorized mutation.
        const methods: readonly string[] = parts[0]?.toLowerCase() === 'evaluate'
          ? ['navigate','goBack','goForward','click','clickAt','drag','fill','type','select','sendKey','upload','evaluate']
          : ['navigate','goBack','goForward','click','clickAt','drag','fill','type','select','sendKey','upload'];
        for (const method of methods) {
          (guarded as unknown as Record<string, unknown>)[method] = (...values: unknown[]) => fns.executeAuthorizedAction!(parts, facts, method, values, lease);
        }
      }
      return executeSingleCommand({...args, command:parts, fns: guarded, authorizationComplete: true});
    }, {automatic: args.automatic, agreement: args.agreement});
  }
  if (cmd === 'act') {
    // POO-400 rule 12: a policy read failure counts as OFF — no fast-model
    // call, guidance instead of the old hard error. External pages stay
    // operable through confirmation cards without this switch (rule 2).
    const policy = await fns.readBrowserPolicy?.().catch(() => undefined);
    if (!policy?.policy.autoAcceptEnabled) {
      return { output: browserAutomaticOffGuidance(), appendReleaseHint: true };
    }
    const substep = parts.slice(1).join(' ').trim();
    if (!substep) throw new Error('act requires a sub-step planned by the main model');
    const decider = args.getFastDecider?.();
    if (!decider) {
      // Rule 5: fast layer absent — report it honestly with a (none) path line.
      return { output: noTwoModelAgreementOutput(['  (none): (none) (0ms)']), appendReleaseHint: true };
    }
    const original = await fns.snapshot();
    // Rule 11: prefilter ONLY above 120 nodes — smaller pages keep the full
    // snapshot (and the whole-JSON page-change check) exactly as before.
    const prefiltered = original.nodes.length > 120 ? selectPrefilteredNodes(original, substep) : null;
    if (prefiltered !== null && prefiltered.length === 0) {
      return {
        output: [
          `No local match for this sub-step among ${original.nodes.length} page elements; the fast models were not called. Nothing was executed.`,
          'Locate the element yourself with find <keyword> (or snapshot), then dispatch the command directly. On external pages, actions that need confirmation show a confirmation card to the user.',
        ].join('\n'),
        appendReleaseHint: true,
      };
    }
    const promptSnapshot = prefiltered !== null ? { ...original, nodes: prefiltered } : original;
    const snapshotText = formatSnapshotText(promptSnapshot).join('\n');
    const result = await decider({ snapshotText, substep });
    const {fuseCommand, isExecutableCommand} = await import('./browser-fast-decider.ts');
    const bothPaths = result.paths.length === 2 && new Set(result.paths.map(p => p.name)).size === 2
      && result.paths.every(p => !p.error && fuseCommand(p.command) === result.suggestedCommand);
    if (result.agreement !== 'both' || !result.suggestedCommand || !bothPaths
      || !isExecutableCommand(result.suggestedCommand, snapshotText)) {
      // Rule 5: no complete agreement — nothing executes; report every path.
      const pathLines = result.paths.map((p) =>
        `  ${p.name}${p.model ? ` (${p.model})` : ''}: ${p.command ?? '(none)'}${p.error ? ` [${p.error}]` : ''} (${p.latencyMs}ms)`,
      );
      return { output: noTwoModelAgreementOutput(pathLines), appendReleaseHint: true };
    }
    const current = await fns.snapshot();
    if (prefiltered !== null) {
      // Rule 11: the prefiltered comparison covers exactly what the models
      // saw — the SAME refs re-rendered from the fresh snapshot plus the URL
      // line, compared line by line with the original candidate lines.
      // Review G2: a `key` suggestion targets the FOCUSED element, so the
      // focused node lines join the comparison (the "(focused)" marker is
      // part of the rendered line). Review N1: the comparison is SYMMETRIC —
      // each side renders its OWN snapshot's focused node — so focus landing
      // on any node after the models ran (including one the prefilter
      // dropped) also reads as a page change; two snapshots without a
      // focused node compare equal.
      const candidateLines = [
        `URL: ${original.url}`,
        ...prefiltered.map((node) => formatNodeLine(node)),
      ];
      const originalFocused = original.nodes.find((node) => node.focused) ?? null;
      const focusedLine = originalFocused ? formatNodeLine(originalFocused) : null;
      const currentFocused = current.nodes.find((node) => node.focused) ?? null;
      const currentFocusedLine = currentFocused ? formatNodeLine(currentFocused) : null;
      const currentLines = [
        `URL: ${current.url}`,
        ...prefiltered.map((node) => {
          const fresh = current.nodes.find((candidate) => candidate.ref === node.ref);
          return fresh ? formatNodeLine(fresh) : null;
        }),
      ];
      const focusedChanged = currentFocusedLine !== focusedLine;
      if (currentLines.some((line) => line === null) || focusedChanged || currentLines.join('\n') !== candidateLines.join('\n')) {
        return { output: 'Page changed while locating the action; re-observe. Nothing was executed.', appendReleaseHint: true };
      }
    } else if (JSON.stringify(current) !== JSON.stringify(original)) {
      return { output: 'Page changed while locating the action; re-observe. Nothing was executed.', appendReleaseHint: true };
    }
    if (result.suggestedCommand === 'done') return {output:'The two models reported this sub-step complete; no browser action was sent.',appendReleaseHint:true};
    // Rules 3/4/6: the act branch only CHOOSES which authorization request to
    // carry — perform() re-derives the whole verdict from its own facts.
    // Not on the auto whitelist (navigation, upload, done verbs…) → confirm.
    const verb = result.suggestedCommand.split(' ')[0]?.toLowerCase() ?? '';
    let agreement: 'auto' | 'confirm';
    if (!ACT_AUTO_EXECUTE_VERBS.includes(verb)) {
      agreement = 'confirm';
    } else {
      // Dangerous-word gate: target text is the ref node's name (the focused
      // node's name for key presses); arguments per the dispatcher's views.
      const ref = /@e\d+/.exec(result.suggestedCommand)?.[0];
      const targetNode = verb === 'key'
        ? original.nodes.find((node) => node.focused)
        : ref ? original.nodes.find((node) => node.ref === ref) : undefined;
      const suggestedParts = result.suggestedCommand.split(' ');
      const argumentText = verb === 'fill' ? fillInputValue(suggestedParts)
        : verb === 'select' ? selectInputValue(suggestedParts)
          : verb === 'key' ? keyStroke(suggestedParts).key
            : '';
      agreement = agreementBlock(verb, targetNode?.name ?? '', argumentText, policy.policy.dangerousWords) === null ? 'auto' : 'confirm';
    }
    const action = await executeSingleCommand({ ...args, command: result.suggestedCommand, authorizationComplete: false, automatic: true, agreement });
    // Review G5: ONE prefix for both agreement verdicts. A 'confirm' verdict
    // may still execute without a card (local-page permission mode, turn or
    // session grants, or the user's own wording), so "confirmed by the user"
    // would be wrong; the original prefix is accurate in every path.
    return { ...action, output: 'Two-model action executed through browser authorization.\n' + action.output };
  }

  if (cmd === 'open') {
    const foreground = parts.includes('--foreground') || parts.includes('-f');
    const windowsBefore = await fns.listWindows();
    const result = await fns.openPanel({ background: !foreground });

    let windowsAfter = await fns.listWindows();
    let win = windowsAfter.find((w) => w.id === result.instanceId);
    let settledByWait = true;
    let usedFocusFallback = false;

    if (foreground) {
      const visibilityResult = await waitForForegroundOpenVisibility({
        fns,
        instanceId: result.instanceId,
      });
      windowsAfter = visibilityResult.windows;
      win = visibilityResult.win;
      settledByWait = visibilityResult.settledByWait;
      usedFocusFallback = visibilityResult.usedFocusFallback;
    }

    const reused = windowsBefore.some((w) => w.id === result.instanceId);
    const mode = foreground ? 'foreground' : 'background';

    const lines = [
      `Opened in-app browser window in ${mode} (instance: ${result.instanceId})`,
      `Window state: ${reused ? 'reused existing window' : 'created new window'}`,
      `Session windows: ${summarizeWindows(windowsAfter)}`,
    ];
    if (foreground) {
      lines.push(`Visibility settle: ${settledByWait ? 'wait-loop' : 'timeout'}${usedFocusFallback ? ' + focus retry' : ''}`);
    }
    if (win) {
      lines.push(
        `Visible: ${win.isVisible}, ownerType: ${win.ownerType}, boundSessionId: ${win.boundSessionId ?? 'none'}`,
      );
    }

    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'navigate') {
    const url = parts.slice(1).join(' ').trim();
    if (!url) throw new Error('navigate requires a URL. Example: navigate https://example.com');

    const before = await getPageMetrics(fns);
    const started = Date.now();
    const result = await fns.navigate(url);
    const elapsedMs = Date.now() - started;
    const after = await getPageMetrics(fns);
    const failed = await fns.getNetworkLogs({ limit: 200, status: 'failed' });

    // Check for security challenge after navigation
    const challenge = await fns.detectChallenge();
    if (challenge.detected) {
      await fns.releaseControl();
      return {
        output: [
          `Security verification detected (${challenge.provider}).`,
          `Signals: ${challenge.signals.join(', ')}`,
          `URL: ${result.url}`,
          '',
          'Browser shown — please complete the verification check.',
          'After verification, run "snapshot" to continue.',
        ].join('\n'),
        appendReleaseHint: false,
      };
    }

    const lines = [
      `Navigated to: ${result.url}`,
      `Title: ${result.title}`,
      `Elapsed: ${elapsedMs}ms`,
      `URL changed: ${before ? before.url !== result.url : 'unknown'}`,
      `Recent failed requests: ${failed.length}`,
    ];
    if (after) {
      lines.push(`Viewport: ${after.viewportWidth}x${after.viewportHeight}, scroll=(${after.scrollX}, ${after.scrollY})`);
    }

    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'snapshot') {
    const snapshot = await fns.snapshot();
    const lines = formatSnapshotText(snapshot);

    const actionableCount = countActionableNodes(snapshot.nodes);
    const nearEmpty = snapshot.nodes.length === 0 || actionableCount <= 2;

    if (nearEmpty) {
      // Check if sparse/empty snapshot is caused by a security challenge
      const challenge = await fns.detectChallenge();
      if (challenge.detected) {
        await fns.releaseControl();

        // Auto-take screenshot for visual confirmation
        let screenshotImage: BrowserCommandImage | undefined;
        try {
          const screenshotResult = await fns.screenshot({ format: 'jpeg' });
          const buf = screenshotResult.imageBuffer;
          if (buf && buf.length > 0) {
            screenshotImage = {
              data: buf.toString('base64'),
              mimeType: 'image/jpeg',
              sizeBytes: buf.length,
            };
          }
        } catch {
          // Screenshot failure shouldn't block the challenge warning
        }

        const challengeLines = [
          `Security verification detected (${challenge.provider}).`,
          `Signals: ${challenge.signals.join(', ')}`,
          `URL: ${snapshot.url}`,
          '',
          `Detected only ${actionableCount} actionable element(s) out of ${snapshot.nodes.length} accessibility nodes.`,
          'This is consistent with a security challenge page blocking normal interaction.',
          'Browser shown — please complete the verification check.',
          'After verification, run "snapshot" to continue.',
        ];

        return {
          output: challengeLines.join('\n'),
          appendReleaseHint: false,
          image: screenshotImage,
        };
      }

      if (snapshot.nodes.length === 0) {
        lines.push('');
        lines.push('No accessibility elements were detected on this view.');
        lines.push('This can happen on canvas-heavy/custom UIs. Try: evaluate <js>, click-at <x> <y>, type <text>, screenshot --annotated.');
      }
    }

    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'find') {
    const query = parts.slice(1).join(' ').trim();
    if (!query) throw new Error('find requires a search query. Example: find login button');

    const snapshot = await fns.snapshot();
    const queryLower = query.toLowerCase();
    const keywords = queryLower.split(/\s+/).filter(Boolean);

    const scored = snapshot.nodes
      .map((node) => {
        const haystack = [node.role, node.name, node.value, node.description]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!keywords.every((kw) => haystack.includes(kw))) return null;
        let score = 0;
        for (const kw of keywords) score += scoreNodeForKeyword(node, kw);
        return { node, score };
      })
      .filter((x): x is { node: typeof snapshot.nodes[number]; score: number } => !!x)
      .sort((a, b) => b.score - a.score);

    if (scored.length === 0) {
      return {
        output: `No elements found matching "${query}" (searched ${snapshot.nodes.length} elements).\nTry a broader search or run "snapshot" to see all elements.`,
        appendReleaseHint: true,
      };
    }

    const lines: string[] = [
      `Found ${scored.length} element(s) matching "${query}" from ${snapshot.nodes.length} scanned elements:`,
    ];
    for (const { node, score } of scored.slice(0, 20)) {
      lines.push(`${formatNodeLine(node, { includeState: false })} (score=${score})`);
    }
    if (scored.length > 20) {
      lines.push(`  ... and ${scored.length - 20} more. Narrow your search.`);
    }
    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'read') {
    // POO-478: the read-only "read page content" command. NOT in the effects
    // set — like snapshot/find it never reaches the authorization layer and
    // never asks, in any permission mode. READ-ONLY on purpose: the page-side
    // probe is an innerText getter (browser-cdp.readText), it fires no page
    // logic and dispatches no input.
    const ref = parts[1];
    if (parts.length > 2) {
      throw new Error('read accepts at most one optional argument: read [@eN]');
    }
    if (ref !== undefined && !/^@e\d+$/.test(ref)) {
      throw new Error('read accepts an optional element ref from the last snapshot. Examples: read, read @e3');
    }
    if (!fns.readText) {
      throw new Error('Reading page text requires an updated desktop');
    }
    const result = await fns.readText(ref);
    const header = ref
      ? `Read element ${ref} text (${result.totalLength} character${result.totalLength === 1 ? '' : 's'})`
      : `Read page text (${result.totalLength} character${result.totalLength === 1 ? '' : 's'})`;
    const lines = [header, result.text];
    if (result.notReady) {
      // 关卡前小修: the whole-page read found NO document body — a navigation
      // is still in flight, not a rendered empty page. The retry is what the
      // model wants here; "no visible text" would push it toward canvas
      // workarounds that answer nothing.
      lines.push('The page is still loading — wait a moment and read again.');
    } else if (result.text.length === 0) {
      lines.push('The page has no visible text. It may be empty or canvas-based — use "snapshot", "find" or a screenshot instead.');
    } else if (result.truncated) {
      // 关卡前小修: "scroll and read again" was misleading — the cap is on the
      // WHOLE-page read and scrolling does not lift it. The two things that
      // actually work are a smaller region or a script read.
      lines.push(`... (truncated at ${result.text.length} of ${result.totalLength} characters — read a smaller region with "read @eN" on a specific element, or read the content with a script)`);
    }
    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'suggest') {
    const substep = parts.slice(1).join(' ').trim();
    if (!substep) {
      throw new Error('suggest requires a sub-step planned by the main model. Example: suggest 点击「登录」');
    }
    const fastDecider = args.getFastDecider?.();
    if (!fastDecider) {
      return {
        output: 'Fast decider is not available in this runtime (no session callback registered). Use "find" + manual commands instead.',
        appendReleaseHint: true,
      };
    }

    const snapshot = await fns.snapshot();
    // POO-400 rule 11: prefilter above 120 elements instead of refusing; a
    // sub-step with no local match returns guidance without calling the
    // fast decider.
    const prefiltered = snapshot.nodes.length > 120 ? selectPrefilteredNodes(snapshot, substep) : null;
    if (prefiltered !== null && prefiltered.length === 0) {
      return {
        output: [
          `No local match for this sub-step among ${snapshot.nodes.length} page elements; the fast decider was not called.`,
          "Locate the element yourself with find <keyword> (or snapshot), or rephrase the sub-step using the element's visible text.",
        ].join('\n'),
        appendReleaseHint: true,
      };
    }

    const snapshotText = formatSnapshotText(prefiltered !== null ? { ...snapshot, nodes: prefiltered } : snapshot).join('\n');
    const result = await fastDecider({ snapshotText, substep });

    const pathLines = result.paths.map((p) =>
      `  ${p.name}: ${p.command ?? '(none)'} ${p.error ? `[${p.error}]` : ''} (${p.latencyMs}ms)`,
    );
    const out: string[] = [`Sub-step: ${substep}`];
    if (result.suggestedCommand) {
      out.push(`Suggested command: ${result.suggestedCommand}`);
      out.push(`Agreement: ${result.agreement}`);
      if (result.dangerous) {
        out.push('⚠ Dangerous-looking target (save/delete/submit/pay/…) — verify before executing.');
      }
      out.push('This is a suggestion only — nothing was executed. Verify the ref, then run the command yourself.');
    } else {
      out.push('No reliable suggestion (paths disagree, failed, or unconfigured). Decide the next command yourself (e.g. "find" to narrow).');
    }
    if (pathLines.length > 0) out.push('Paths:', ...pathLines);
    return { output: out.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'click') {
    const ref = parts[1];
    if (!ref) throw new Error('click requires a ref. Example: click @e1');
    const waitForRaw = parts[2] as 'none' | 'navigation' | 'network-idle' | undefined;
    const timeoutRaw = parts[3];
    const waitFor = waitForRaw && ['none', 'navigation', 'network-idle'].includes(waitForRaw)
      ? waitForRaw
      : undefined;
    if (waitForRaw && !waitFor) {
      throw new Error('click waitFor must be one of: none, navigation, network-idle');
    }
    const timeoutMs = timeoutRaw ? Number(timeoutRaw) : undefined;
    if (timeoutRaw && Number.isNaN(timeoutMs)) {
      throw new Error(`Invalid click timeout "${timeoutRaw}". Expected a number.`);
    }

    const before = await getPageMetrics(fns);
    const started = Date.now();
    await fns.click(ref, { waitFor, timeoutMs });
    const elapsedMs = Date.now() - started;
    const after = await getPageMetrics(fns);

    const urlChanged = before && after ? before.url !== after.url : false;

    // Check challenge after click regardless of URL change (same-URL challenges are common)
    const challenge = await fns.detectChallenge();
    if (challenge.detected) {
      await fns.releaseControl();
      return {
        output: [
          `Clicked element ${ref} — security challenge detected (${challenge.provider}).`,
          `URL changed: ${urlChanged}`,
          `Signals: ${challenge.signals.join(', ')}`,
          '',
          'Browser shown — please complete the verification check.',
          'After verification, run "snapshot" to continue.',
        ].join('\n'),
        appendReleaseHint: false,
      };
    }

    const lines = [
      `Clicked element ${ref}${waitFor ? ` (waitFor=${waitFor})` : ''}`,
      `Elapsed: ${elapsedMs}ms`,
      `URL changed: ${urlChanged}`,
      `Active element: ${describeActive(after)}`,
    ];
    if (before && after) {
      lines.push(`Scroll Y: ${Math.round(before.scrollY)} → ${Math.round(after.scrollY)}`);
    }

    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'click-at') {
    const xRaw = parts[1];
    const yRaw = parts[2];
    if (!xRaw || !yRaw) throw new Error('click-at requires x and y coordinates. Example: click-at 350 200');
    const x = Number(xRaw);
    const y = Number(yRaw);
    if (Number.isNaN(x) || Number.isNaN(y)) {
      throw new Error('click-at coordinates must be numbers. Example: click-at 350 200');
    }

    const before = await getPageMetrics(fns);
    const started = Date.now();
    await fns.clickAt(x, y);
    const elapsedMs = Date.now() - started;
    const after = await getPageMetrics(fns);

    const lines = [
      `Clicked at coordinates (${x}, ${y})`,
      `Elapsed: ${elapsedMs}ms`,
      `Within viewport: ${before ? x >= 0 && y >= 0 && x <= before.viewportWidth && y <= before.viewportHeight : 'unknown'}`,
      `Active element: ${describeActive(after)}`,
    ];
    if (before && after) {
      lines.push(`Scroll Y: ${Math.round(before.scrollY)} → ${Math.round(after.scrollY)}`);
    }

    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'drag') {
    const x1Raw = parts[1];
    const y1Raw = parts[2];
    const x2Raw = parts[3];
    const y2Raw = parts[4];
    if (!x1Raw || !y1Raw || !x2Raw || !y2Raw) {
      throw new Error('drag requires 4 coordinates: x1 y1 x2 y2. Example: drag 100 200 300 400');
    }
    const x1 = Number(x1Raw);
    const y1 = Number(y1Raw);
    const x2 = Number(x2Raw);
    const y2 = Number(y2Raw);
    if (Number.isNaN(x1) || Number.isNaN(y1) || Number.isNaN(x2) || Number.isNaN(y2)) {
      throw new Error('drag coordinates must be numbers. Example: drag 100 200 300 400');
    }

    const before = await getPageMetrics(fns);
    const started = Date.now();
    await fns.drag(x1, y1, x2, y2);
    const elapsedMs = Date.now() - started;
    const after = await getPageMetrics(fns);

    const distance = Math.round(Math.sqrt((x2 - x1) ** 2 + (y2 - y1) ** 2));
    const lines = [
      `Dragged from (${x1}, ${y1}) to (${x2}, ${y2})`,
      `Distance: ${distance}px`,
      `Elapsed: ${elapsedMs}ms`,
      `Active element: ${describeActive(after)}`,
    ];
    if (before && after) {
      lines.push(`Scroll Y: ${Math.round(before.scrollY)} → ${Math.round(after.scrollY)}`);
    }

    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'fill') {
    const ref = parts[1];
    const value = parts.slice(2).join(' ');
    if (!ref || value === undefined) throw new Error('fill requires ref and value. Example: fill @e5 hello world');

    const before = await getPageMetrics(fns);
    await fns.fill(ref, value);
    const after = await getPageMetrics(fns);

    return {
      output: [
        `Filled element ${ref} with "${value}"`,
        `Value length: ${value.length} characters`,
        `Active element before: ${describeActive(before)}`,
        `Active element after: ${describeActive(after)}`,
      ].join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'type') {
    const text = parts.slice(1).join(' ');
    if (!text) throw new Error('type requires text. Example: type Hello World');

    const before = await getPageMetrics(fns);
    await fns.type(text);
    const after = await getPageMetrics(fns);

    return {
      output: [
        `Typed ${text.length} characters into focused element`,
        `Active element before: ${describeActive(before)}`,
        `Active element after: ${describeActive(after)}`,
      ].join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'select') {
    const parsed = parseSelectCommand(parts);
    const { ref, value, assertText, assertValue, timeoutMs } = parsed;

    await fns.select(ref, value);
    const after = await getPageMetrics(fns);
    const verification = await verifySelectResult({
      fns,
      ref,
      selectedValue: value,
      assertText,
      assertValue,
      timeoutMs,
    });

    const warnings: string[] = [];
    if (!verification.selectedRefMatched) {
      warnings.push('selected control did not reflect requested value in accessibility snapshot');
    }
    if (assertText && !verification.assertTextMatched) {
      warnings.push(`assert-text did not match: "${assertText}"`);
    }
    if (assertValue && !verification.assertValueMatched) {
      warnings.push(`assert-value did not match: "${assertValue}"`);
    }

    const verificationStatus = warnings.length === 0 ? 'verified' : 'warning';

    return {
      output: [
        `Selected "${value}" in element ${ref} (${verificationStatus})`,
        `Verification: selectedRefMatched=${verification.selectedRefMatched}, assertTextMatched=${verification.assertTextMatched}, assertValueMatched=${verification.assertValueMatched}`,
        `Verification time: ${verification.elapsedMs}ms (timeout=${timeoutMs}ms)`,
        ...(warnings.length > 0
          ? [
            `Warning: select interaction succeeded but effective form state could not be fully verified.`,
            ...warnings.map((warning) => `- ${warning}`),
            'Tip: retry with --assert-text and/or --assert-value targeting downstream field changes.',
          ]
          : []),
        `Value length: ${value.length} characters`,
        `Active element after: ${describeActive(after)}`,
      ].join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'upload') {
    const ref = parts[1];
    const filePaths = parts.slice(2);
    if (!ref || filePaths.length === 0) {
      throw new Error('upload requires ref and file path(s). Example: upload @e3 /path/to/file.pdf');
    }

    await fns.upload(ref, filePaths);
    const after = await getPageMetrics(fns);
    const fileList = filePaths.length === 1
      ? filePaths[0]
      : `${filePaths.length} files:\n${filePaths.map((p) => `  - ${p}`).join('\n')}`;

    return {
      output: [
        `Uploaded ${fileList} to element ${ref}`,
        `Active element after: ${describeActive(after)}`,
      ].join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'set-clipboard') {
    const text = parts.slice(1).join(' ');
    if (!text) throw new Error('set-clipboard requires text. Example: set-clipboard Hello World');
    await fns.setClipboard(text);

    const lineCount = text.length === 0 ? 0 : text.split(/\r?\n/).length;
    const tabCount = (text.match(/\t/g) ?? []).length;

    return {
      output: [
        `Clipboard set (${text.length} characters)`,
        `Lines: ${lineCount}, tabs: ${tabCount}`,
      ].join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'get-clipboard') {
    const text = await fns.getClipboard();
    if (!text) {
      return { output: '(empty clipboard)', appendReleaseHint: true };
    }

    const lineCount = text.split(/\r?\n/).length;
    const tabCount = (text.match(/\t/g) ?? []).length;
    const preview = text.length > 800 ? `${text.slice(0, 800)}\n... (truncated preview)` : text;

    return {
      output: [
        `Clipboard content (${text.length} chars, ${lineCount} lines, ${tabCount} tabs):`,
        preview,
      ].join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'paste') {
    const text = parts.slice(1).join(' ');
    if (!text) throw new Error('paste requires text. Example: paste Hello World');
    await fns.setClipboard(text);
    const platform = args.platform ?? process.platform;
    const isMac = platform === 'darwin';
    await fns.sendKey({ key: 'v', modifiers: [isMac ? 'meta' : 'control'] });

    const lineCount = text.length === 0 ? 0 : text.split(/\r?\n/).length;
    const tabCount = (text.match(/\t/g) ?? []).length;

    return {
      output: [
        `Pasted ${text.length} characters`,
        `Shortcut used: ${isMac ? 'Cmd+V' : 'Ctrl+V'}`,
        `Lines: ${lineCount}, tabs: ${tabCount}`,
      ].join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'screenshot') {
    // POO-286 U6: parse --save before the legacy flag reads so validation
    // errors surface before any capture. Unknown flags remain silently ignored.
    const savePath = parseScreenshotSavePath(parts);
    if (savePath !== undefined) {
      return executeScreenshotWithSave(args, savePath);
    }

    const annotate = parts.includes('--annotated') || parts.includes('-a');
    const usePng = parts.includes('--png');
    const format = usePng ? 'png' as const : 'jpeg' as const;

    const started = Date.now();
    const result = await fns.screenshot({ annotate, format });
    const elapsedMs = Date.now() - started;
    const buf = result.imageBuffer;
    const base64 = buf.toString('base64');
    if (!buf || buf.length === 0 || !base64) {
      throw new Error('Screenshot capture returned empty image data. Try waiting for page load (browser_tool wait network-idle), then retry browser_tool screenshot.');
    }

    const ext = result.imageFormat === 'jpeg' ? 'JPG' : 'PNG';
    const mimeType = result.imageFormat === 'jpeg' ? 'image/jpeg' as const : 'image/png' as const;
    const lines = [
      annotate
        ? `Annotated screenshot captured (${formatBytes(buf.length)} ${ext}) — element refs (@eN) are overlaid on interactive elements`
        : `Screenshot captured (${formatBytes(buf.length)} ${ext})`,
      `Capture time: ${elapsedMs}ms`,
    ];
    const metadata = result.metadata as Record<string, unknown> | undefined;
    const viewport = metadata?.viewport as { width?: number; height?: number; dpr?: number } | undefined;
    if (viewport?.width && viewport?.height) {
      lines.push(`Viewport: ${viewport.width}x${viewport.height} @ DPR ${viewport.dpr ?? 1}`);
    }
    const targets = (metadata?.targets as Array<unknown> | undefined)?.length;
    if (typeof targets === 'number') {
      lines.push(`Annotated targets: ${targets}`);
    }
    if (result.metadata) {
      lines.push('', 'Metadata:', JSON.stringify(result.metadata, null, 2));
    }

    return {
      output: lines.join('\n'),
      appendReleaseHint: true,
      image: {
        data: base64,
        mimeType,
        sizeBytes: buf.length,
      },
    };
  }

  if (cmd === 'screenshot-region') {
    const rest = parts.slice(1);
    if (rest.length === 0) {
      throw new Error('screenshot-region requires either coordinates, --ref, or --selector.');
    }

    const usePng = rest.includes('--png');
    const format = usePng ? 'png' as const : 'jpeg' as const;
    const filteredRest = rest.filter((t) => t !== '--png');

    const parsePadding = (tokens: string[]) => {
      const idx = tokens.findIndex((t) => t === '--padding');
      if (idx === -1) return { padding: undefined as number | undefined, cleaned: tokens };
      const raw = tokens[idx + 1];
      if (!raw) throw new Error('Missing value for --padding');
      const padding = Number(raw);
      if (Number.isNaN(padding)) throw new Error(`Invalid padding "${raw}". Expected a number.`);
      const cleaned = [...tokens.slice(0, idx), ...tokens.slice(idx + 2)];
      return { padding, cleaned };
    };

    const { padding, cleaned } = parsePadding(filteredRest);

    let screenshotArgs: BrowserScreenshotRegionArgs;
    let targetDescription = '';
    if (cleaned[0] === '--ref') {
      const ref = cleaned[1];
      if (!ref) throw new Error('screenshot-region --ref requires a ref value.');
      screenshotArgs = { ref, padding, format };
      targetDescription = `ref ${ref}`;
    } else if (cleaned[0] === '--selector') {
      const selector = cleaned.slice(1).join(' ').trim();
      if (!selector) throw new Error('screenshot-region --selector requires a CSS selector value.');
      screenshotArgs = { selector, padding, format };
      targetDescription = `selector ${selector}`;
    } else {
      if (cleaned.length < 4) {
        throw new Error('screenshot-region coordinates require: x y width height');
      }
      const [xRaw, yRaw, widthRaw, heightRaw] = cleaned;
      const x = Number(xRaw);
      const y = Number(yRaw);
      const width = Number(widthRaw);
      const height = Number(heightRaw);
      if ([x, y, width, height].some((n) => Number.isNaN(n))) {
        throw new Error('screenshot-region coordinates must be numbers.');
      }
      screenshotArgs = { x, y, width, height, padding, format };
      targetDescription = `box (${x}, ${y}, ${width}x${height})`;
    }

    const started = Date.now();
    const result = await fns.screenshotRegion(screenshotArgs);
    const elapsedMs = Date.now() - started;
    const buf = result.imageBuffer;
    const base64 = buf.toString('base64');
    if (!buf || buf.length === 0 || !base64) {
      throw new Error('Region screenshot capture returned empty image data. Try adjusting the region/selector or waiting for page load, then retry browser_tool screenshot-region.');
    }

    const ext = result.imageFormat === 'jpeg' ? 'JPG' : 'PNG';
    const mimeType = result.imageFormat === 'jpeg' ? 'image/jpeg' as const : 'image/png' as const;
    const lines = [
      `Region screenshot captured (${formatBytes(buf.length)} ${ext})`,
      `Target: ${targetDescription}${typeof padding === 'number' ? `, padding=${padding}` : ''}`,
      `Capture time: ${elapsedMs}ms`,
    ];
    if (result.metadata) {
      lines.push('', 'Metadata:', JSON.stringify(result.metadata, null, 2));
    }

    return {
      output: lines.join('\n'),
      appendReleaseHint: true,
      image: {
        data: base64,
        mimeType,
        sizeBytes: buf.length,
      },
    };
  }

  if (cmd === 'console') {
    const limitRaw = parts[1];
    const levelRaw = parts[2];
    const limit = limitRaw ? Number(limitRaw) : undefined;
    if (limitRaw && Number.isNaN(limit)) {
      throw new Error(`Invalid console limit "${limitRaw}". Expected a number.`);
    }
    const level = (levelRaw ?? 'all') as NonNullable<BrowserConsoleArgs['level']>;
    if (!['all', 'log', 'info', 'warn', 'error'].includes(level)) {
      throw new Error(`Invalid console level "${String(levelRaw)}". Use one of: all, log, info, warn, error.`);
    }

    const entries = await fns.getConsoleLogs({ limit, level });
    const levelCounts = entries.reduce<Record<string, number>>((acc, entry) => {
      acc[entry.level] = (acc[entry.level] ?? 0) + 1;
      return acc;
    }, {});

    const lines: string[] = [
      `Console entries (${entries.length}) for level=${level}: log=${levelCounts.log ?? 0}, info=${levelCounts.info ?? 0}, warn=${levelCounts.warn ?? 0}, error=${levelCounts.error ?? 0}`,
    ];

    if (entries.length > 0) {
      lines.push(`Range: ${new Date(entries[0]!.timestamp).toISOString()} → ${new Date(entries[entries.length - 1]!.timestamp).toISOString()}`);
    }

    for (const entry of entries) {
      lines.push(`[${new Date(entry.timestamp).toISOString()}] [${entry.level}] ${entry.message}`);
    }
    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'window-resize') {
    const widthRaw = parts[1];
    const heightRaw = parts[2];
    if (!widthRaw || !heightRaw) throw new Error('window-resize requires width and height. Example: window-resize 1280 720');
    const width = Number(widthRaw);
    const height = Number(heightRaw);
    if (Number.isNaN(width) || Number.isNaN(height)) {
      throw new Error('window-resize width and height must be numbers.');
    }

    const resized = await fns.windowResize({ width, height });
    const clamped = resized.width !== width || resized.height !== height;

    // Addendum B4: the manager reports the WINDOW contentSize, which is not
    // the page viewport — a hidden or docked window resizes nothing. Read the
    // page's real viewport afterwards so the model does not plan crop math on
    // a false report.
    const metrics = await getPageMetrics(fns);
    const lines = [
      `Window resized to ${resized.width}x${resized.height}`,
      `Requested: ${width}x${height}${clamped ? ' (adjusted by platform constraints)' : ''}`,
    ];
    if (metrics && metrics.viewportWidth > 0 && metrics.viewportHeight > 0) {
      lines.push(`Viewport: ${metrics.viewportWidth}x${metrics.viewportHeight}`);
      const offWidth = Math.abs(metrics.viewportWidth - width);
      const offHeight = Math.abs(metrics.viewportHeight - height);
      if (offWidth > 2 || offHeight > 2) {
        lines.push('The page viewport did not change to the requested size (the window is hidden or docked). Trust the Viewport line of "screenshot --save" for crop math.');
      }
    } else {
      lines.push('Viewport: unknown');
    }

    return {
      output: lines.join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'network') {
    const limitRaw = parts[1];
    const statusRaw = parts[2] as BrowserNetworkArgs['status'] | undefined;
    const limit = limitRaw ? Number(limitRaw) : undefined;
    if (limitRaw && Number.isNaN(limit)) {
      throw new Error(`Invalid network limit "${limitRaw}". Expected a number.`);
    }
    const status = statusRaw ?? 'all';
    if (!['all', 'failed', '2xx', '3xx', '4xx', '5xx'].includes(status)) {
      throw new Error(`Invalid network status "${String(statusRaw)}". Use one of: all, failed, 2xx, 3xx, 4xx, 5xx.`);
    }
    const entries = await fns.getNetworkLogs({ limit, status });
    const buckets = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 };
    const hostCounts = new Map<string, number>();

    for (const entry of entries) {
      buckets[statusBucket(entry.status)] += 1;
      try {
        const host = new URL(entry.url).hostname;
        hostCounts.set(host, (hostCounts.get(host) ?? 0) + 1);
      } catch {
        // ignore malformed urls
      }
    }

    const failed = buckets['4xx'] + buckets['5xx'] + buckets.other;
    const topHosts = Array.from(hostCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([host, count]) => `${host}(${count})`)
      .join(', ');

    const lines: string[] = [
      `Network entries (${entries.length}) for status=${status}: 2xx=${buckets['2xx']} 3xx=${buckets['3xx']} 4xx=${buckets['4xx']} 5xx=${buckets['5xx']} other=${buckets.other}`,
      `Failed ratio: ${formatPercent(failed, entries.length || 1)}${topHosts ? `, top hosts: ${topHosts}` : ''}`,
    ];

    for (const entry of entries) {
      lines.push(`[${new Date(entry.timestamp).toISOString()}] ${entry.method} ${entry.status} ${entry.resourceType} ${entry.url}`);
    }
    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'wait') {
    const kind = parts[1] as BrowserWaitArgs['kind'] | undefined;
    if (!kind || !['selector', 'text', 'url', 'network-idle'].includes(kind)) {
      throw new Error('wait requires kind: selector|text|url|network-idle');
    }

    let value: string | undefined;
    let timeoutMs: number | undefined;
    if (kind === 'network-idle') {
      const timeoutRaw = parts[2];
      timeoutMs = timeoutRaw ? Number(timeoutRaw) : undefined;
      if (timeoutRaw && Number.isNaN(timeoutMs)) {
        throw new Error(`Invalid wait timeout "${timeoutRaw}". Expected a number.`);
      }
    } else {
      value = parts[2];
      if (!value) throw new Error(`wait ${kind} requires a value.`);
      const timeoutRaw = parts[3];
      timeoutMs = timeoutRaw ? Number(timeoutRaw) : undefined;
      if (timeoutRaw && Number.isNaN(timeoutMs)) {
        throw new Error(`Invalid wait timeout "${timeoutRaw}". Expected a number.`);
      }
    }

    const started = Date.now();
    const result = await fns.waitFor({ kind, value, timeoutMs });
    const totalElapsed = Date.now() - started;

    return {
      output: [
        `Wait succeeded (${result.kind}) in ${result.elapsedMs}ms — ${result.detail}`,
        `Configured timeout: ${timeoutMs ?? 'default'}, wall time: ${totalElapsed}ms`,
      ].join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'key') {
    const key = parts[1];
    if (!key) throw new Error('key requires key value. Example: key Enter');
    const modifiers = (parts[2] ? parts[2].split('+') : []) as Array<'shift' | 'control' | 'alt' | 'meta'>;
    for (const m of modifiers) {
      if (!['shift', 'control', 'alt', 'meta'].includes(m)) {
        throw new Error(`Invalid key modifier "${m}". Use shift|control|alt|meta`);
      }
    }

    const before = await getPageMetrics(fns);
    await fns.sendKey({ key, modifiers });
    const after = await getPageMetrics(fns);

    return {
      output: [
        `Key sent: ${key}${modifiers.length ? ` (${modifiers.join('+')})` : ''}`,
        `Active element before: ${describeActive(before)}`,
        `Active element after: ${describeActive(after)}`,
      ].join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'downloads') {
    const actionRaw = parts[1] as BrowserDownloadsArgs['action'] | undefined;
    const action = actionRaw && ['list', 'wait'].includes(actionRaw) ? actionRaw : 'list';
    const valueRaw = parts[2];
    const valueNum = valueRaw ? Number(valueRaw) : undefined;
    if (valueRaw && Number.isNaN(valueNum)) {
      throw new Error(`Invalid downloads numeric value "${valueRaw}".`);
    }

    const entries = await fns.getDownloads({
      action,
      ...(action === 'wait' ? { timeoutMs: valueNum } : { limit: valueNum }),
    });

    const states = entries.reduce<Record<string, number>>((acc, entry) => {
      acc[entry.state] = (acc[entry.state] ?? 0) + 1;
      return acc;
    }, {});

    const lines: string[] = [
      `Downloads (${entries.length}) action=${action}: started=${states.started ?? 0}, completed=${states.completed ?? 0}, interrupted=${states.interrupted ?? 0}, cancelled=${states.cancelled ?? 0}`,
    ];

    for (const entry of entries) {
      const savePathSuffix = entry.savePath ? ` -> ${entry.savePath}` : '';
      lines.push(
        `[${new Date(entry.timestamp).toISOString()}] [${entry.state}] ${entry.filename} (${formatBytes(entry.bytesReceived)}/${formatBytes(entry.totalBytes)})${savePathSuffix}`,
      );
    }
    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'scroll') {
    const direction = parts[1] as 'up' | 'down' | 'left' | 'right' | undefined;
    const amountRaw = parts[2];
    if (!direction || !['up', 'down', 'left', 'right'].includes(direction)) {
      throw new Error('scroll requires direction up|down|left|right. Example: scroll down 800');
    }
    const amount = amountRaw ? Number(amountRaw) : undefined;
    if (amountRaw && Number.isNaN(amount)) {
      throw new Error(`Invalid scroll amount "${amountRaw}". Expected a number.`);
    }

    const requested = amount ?? 500;
    const before = await getPageMetrics(fns);
    await fns.scroll(direction, amount);
    const after = await getPageMetrics(fns);

    if (!before || !after) {
      return { output: `Scrolled ${direction} by ${requested}px`, appendReleaseHint: true };
    }

    const axis = direction === 'left' || direction === 'right' ? 'x' : 'y';
    const beforePos = axis === 'x' ? before.scrollX : before.scrollY;
    const afterPos = axis === 'x' ? after.scrollX : after.scrollY;
    const delta = Math.round(afterPos - beforePos);
    const max = axis === 'x' ? after.maxScrollX : after.maxScrollY;
    const progress = max > 0 ? `${((afterPos / max) * 100).toFixed(1)}%` : '0.0%';
    const atEdge = axis === 'x'
      ? (after.scrollX <= 0 || after.scrollX >= after.maxScrollX)
      : (after.scrollY <= 0 || after.scrollY >= after.maxScrollY);

    const lines = [
      `Scrolled ${direction} by ${requested}px (actual ${delta >= 0 ? '+' : ''}${delta}px)`,
      `${axis.toUpperCase()}: ${Math.round(beforePos)} → ${Math.round(afterPos)} / ${Math.round(max)} (${progress})`,
      `Viewport: ${after.viewportWidth}x${after.viewportHeight}, document: ${after.documentWidth}x${after.documentHeight}`,
      `Reached edge: ${atEdge}`,
    ];

    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'back') {
    const before = await getPageMetrics(fns);
    await fns.goBack();
    const after = await getPageMetrics(fns);

    const lines = ['Navigated back'];
    if (before && after) {
      lines.push(`URL: ${before.url} → ${after.url}`);
      lines.push(`Title: ${before.title || '(untitled)'} → ${after.title || '(untitled)'}`);
    }
    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'forward') {
    const before = await getPageMetrics(fns);
    await fns.goForward();
    const after = await getPageMetrics(fns);

    const lines = ['Navigated forward'];
    if (before && after) {
      lines.push(`URL: ${before.url} → ${after.url}`);
      lines.push(`Title: ${before.title || '(untitled)'} → ${after.title || '(untitled)'}`);
    }
    return { output: lines.join('\n'), appendReleaseHint: true };
  }

  if (cmd === 'evaluate') {
    const expression = parts.slice(1).join(' ').trim();
    if (!expression) throw new Error('evaluate requires an expression. Example: evaluate document.title');
    const result = await fns.evaluate(expression);
    const type = Array.isArray(result) ? 'array' : (result === null ? 'null' : typeof result);

    let rendered: string;
    if (typeof result === 'string') {
      rendered = result;
    } else {
      try {
        rendered = JSON.stringify(result, null, 2);
      } catch {
        rendered = String(result);
      }
    }

    const wasTruncated = rendered.length > 6000;
    if (wasTruncated) {
      rendered = `${rendered.slice(0, 6000)}\n... (truncated)`;
    }

    return {
      output: [`Evaluate result type: ${type}`, rendered].join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'focus') {
    const instanceId = parts[1];
    const result = await fns.focusWindow(instanceId);
    const windows = await fns.listWindows();
    const target = windows.find((w) => w.id === result.instanceId);

    const lines = [
      `Focused browser window ${result.instanceId}`,
      `Title: ${result.title || 'New Tab'}`,
      `URL: ${result.url || 'about:blank'}`,
      `Session windows: ${summarizeWindows(windows)}`,
    ];
    if (target) {
      const lockState = target.boundSessionId ? `locked-session(${target.boundSessionId})` : 'unlocked';
      lines.push(`Lock state: ${lockState}, visible: ${target.isVisible}`);
    }

    return {
      output: lines.join('\n'),
      appendReleaseHint: true,
    };
  }

  if (cmd === 'windows') {
    const windows = await fns.listWindows();
    const available = windows.filter((w) => !w.boundSessionId || w.boundSessionId === args.sessionId).length;
    const lines: string[] = [`Browser windows (${windows.length}) — ${summarizeWindows(windows)}, availableToSession=${available}`];

    for (const w of windows) {
      const lockState = w.boundSessionId ? `locked-session(${w.boundSessionId})` : 'unlocked';
      const availableToSession = !w.boundSessionId || w.boundSessionId === args.sessionId;
      lines.push(
        '',
        `- ${w.id}`,
        `  title: ${w.title || 'New Tab'}`,
        `  url: ${w.url || 'about:blank'}`,
        `  visible: ${w.isVisible}`,
        `  ownerType: ${w.ownerType}`,
        `  ownerSessionId: ${w.ownerSessionId ?? 'none'}`,
        `  boundSessionId: ${w.boundSessionId ?? 'none'}`,
        `  lockState: ${lockState}`,
        `  availableToSession: ${availableToSession}`,
        `  agentControlActive: ${!!w.agentControlActive}`,
      );
    }

    return { output: lines.join('\n'), appendReleaseHint: false };
  }

  if (cmd === 'release') {
    const targetArg = parts[1];
    if (parts.length > 2) {
      throw new Error('release accepts at most one optional argument: [windowId|all]');
    }

    const before = await fns.listWindows();
    const activeOverlays = before.filter((w) => !!w.agentControlActive).length;
    const lifecycle = await fns.releaseControl(targetArg);
    const after = await fns.listWindows();
    const activeAfter = after.filter((w) => !!w.agentControlActive).length;

    const title = lifecycle.action === 'released'
      ? 'Browser control released. Agent overlay dismissed.'
      : 'No browser overlay was released.';

    return {
      output: [
        title,
        formatLifecycleResultLine(lifecycle),
        `Overlays active: ${activeOverlays} → ${activeAfter}`,
      ].join('\n'),
      appendReleaseHint: false,
    };
  }

  if (cmd === 'close') {
    const targetArg = parts[1];
    if (parts.length > 2) {
      throw new Error('close accepts at most one optional argument: [windowId]');
    }

    const before = await fns.listWindows();
    const lifecycle = await fns.closeWindow(targetArg);
    const after = await fns.listWindows();

    const title = lifecycle.action === 'closed'
      ? 'Browser window closed and destroyed.'
      : 'No browser window was closed.';

    return {
      output: [
        title,
        formatLifecycleResultLine(lifecycle),
        `Session windows: ${summarizeWindows(before)} → ${summarizeWindows(after)}`,
      ].join('\n'),
      appendReleaseHint: false,
    };
  }

  if (cmd === 'hide') {
    const targetArg = parts[1];
    if (parts.length > 2) {
      throw new Error('hide accepts at most one optional argument: [windowId]');
    }

    const before = await fns.listWindows();
    const lifecycle = await fns.hideWindow(targetArg);
    const after = await fns.listWindows();

    const title = lifecycle.action === 'hidden'
      ? 'Browser window hidden. Use "open" to show it again.'
      : 'No browser window was hidden.';

    return {
      output: [
        title,
        formatLifecycleResultLine(lifecycle),
        `Session windows: ${summarizeWindows(before)} → ${summarizeWindows(after)}`,
      ].join('\n'),
      appendReleaseHint: false,
    };
  }

  throw new Error(`Unknown browser_tool command "${cmd}". Use "--help" to see supported commands.`);
}

/**
 * POO-286 U6 + addendum B2: `screenshot --save <path.png>`. Forces PNG,
 * captures WITHOUT `includeMetadata` (the manager's metadata has never carried
 * a viewport, and that flag would draw a metadata overlay onto the capture),
 * then hands the bytes to the session-provided saver which writes them inside
 * the session working directory (strict boundary + atomic write live there).
 * No fallback: when the saver is missing (session has no working directory)
 * or the save fails, the whole command fails — nothing is written to any
 * other location.
 *
 * The `Viewport:` line that the crop math consumes (`vbox × dpr`) is derived
 * from the page's CSS viewport (`getPageMetrics`) plus the PNG pixel size read
 * from the IHDR header; `dpr` is PNG pixels per CSS pixel.
 */
async function executeScreenshotWithSave(
  args: {
    fns: BrowserPaneFns;
    saveScreenshot?: SaveScreenshotFn;
    resolveSavePath?: (savePath: string) => Promise<unknown>;
  },
  savePath: string,
): Promise<BrowserCommandResult> {
  const saveScreenshot = args.saveScreenshot;
  if (!saveScreenshot) {
    throw new Error('--save requires a session working directory; use it in a session that has a working directory set.');
  }

  // Review R3: prevalidate the path through the session boundary BEFORE the
  // capture — the real-device report showed `--save ../escape.png` burning a
  // screenshot and then failing with a misleading `empty image buffer`. A
  // rejection here (path_outside_working_directory, grammar, …) propagates
  // verbatim and NO screenshot is taken.
  if (args.resolveSavePath) {
    await args.resolveSavePath(savePath);
  }

  const result = await args.fns.screenshot({ annotate: false, format: 'png' });
  const buf = result.imageBuffer;
  if (!buf || buf.length === 0) {
    throw new Error('Screenshot capture returned empty image data. Try waiting for page load (browser_tool wait network-idle), then retry browser_tool screenshot.');
  }

  const savedResult = await saveScreenshot(savePath, { data: buf, mimeType: 'image/png' });

  const metrics = await getPageMetrics(args.fns);
  const pixels = readPngPixelSize(buf);
  const cssWidth = metrics?.viewportWidth ?? 0;
  const cssHeight = metrics?.viewportHeight ?? 0;
  let viewport: BrowserScreenshotSavedInfo['viewport'];
  let viewportNote: BrowserScreenshotSavedInfo['viewportNote'];
  let viewportLine: string;
  if (cssWidth > 0 && cssHeight > 0 && pixels) {
    const dprWidth = pixels.width / cssWidth;
    const dprHeight = pixels.height / cssHeight;
    const dpr = round2(dprWidth);
    if (Math.abs(dprWidth - dprHeight) / Math.min(dprWidth, dprHeight) > 0.02) {
      // The CSS viewport and the PNG pixels disagree — trust the PNG pixels.
      viewport = { width: pixels.width, height: pixels.height, dpr };
      viewportNote = 'css-mismatch';
      viewportLine = `Viewport: ${pixels.width}x${pixels.height} @ DPR ${dpr} (CSS size mismatch)`;
    } else {
      viewport = { width: cssWidth, height: cssHeight, dpr };
      viewportLine = `Viewport: ${cssWidth}x${cssHeight} @ DPR ${dpr}`;
    }
  } else if (pixels) {
    viewportLine = `Viewport: ${pixels.width}x${pixels.height} px (CSS size unavailable)`;
  } else {
    viewportLine = 'Viewport: unknown';
  }

  return {
    output: [
      `Screenshot saved (${formatBytes(savedResult.bytes)})`,
      `Saved to: ${savedResult.path}`,
      viewportLine,
    ].join('\n'),
    appendReleaseHint: true,
    saved: {
      relativePath: savedResult.path,
      absolutePath: savedResult.absolutePath,
      bytes: savedResult.bytes,
      ...(viewport !== undefined ? { viewport } : {}),
      ...(viewportNote ? { viewportNote } : {}),
    },
  };
}
