/**
 * POO-534 — 回合产出记账（够分量门槛与出场① 判定的输入），纯函数。
 *
 * worker（session-server 的工具包装层）与测试共用同一口径：
 *  - 写入字节（阻塞 2 修正口径；三轮阻塞修正形状）：按**本回合实际写入的
 *    内容字节**累计，不取文件盘上大小——≥4KB 文件改一行只算一行的新文本
 *    （NP-16 不误伤）。Write 按 `content` 字节数；Edit/MultiEdit 按
 *    `edits[].newText`（Pi SDK 0.73.1 真实形状）＋顶层 `newText`，兼容
 *    `new_string`（Claude 形状）累加；每次成功写入累加（同一文件多次写入
 *    求和）。Bash 等命令产出的文件**不在本口径内**（无内容字节可取）——
 *    已知局限，归验收观察。
 *  - 读取路径（建议 13 修正口径）：只计 `Read` 的**成功**读取；目录类工具
 *    （Grep/Glob/Find/Ls）的目录参数不计；路径字符串归一化（trim＋去尾斜杠）。
 *  - delegate / generate_app 标记：delegate 只要调用过就置位（无论成败）；
 *    generate_app 只在成功时置位。
 *
 * 本模块不得依赖 pi-agent-server / server-core。
 */

/** 需要归一化的最小工具输入形状。 */
export type TurnOutputToolArgs = Record<string, unknown>;

export interface TurnOutputState {
  /** 本回合写入过的路径（去重；用于请求载荷）。 */
  writtenPaths: Set<string>;
  /** 本回合实际写入的内容字节累计（口径见文件头注）。 */
  writtenBytesTotal: number;
  /** 本回合成功读取过的不同文件路径（出场① 判定的输入；只计 Read）。 */
  readPaths: Set<string>;
  /** `generate_app` 跑过（门槛的第二支）。 */
  generateAppCalled: boolean;
  /** `delegate` 调用过（出场① 判定的输入；无论成败）。 */
  delegateCalled: boolean;
  /** 出场① 提示本轮是否已发（每轮最多一次）。 */
  batchNudged: boolean;
}

export function createTurnOutputState(): TurnOutputState {
  return { writtenPaths: new Set(), writtenBytesTotal: 0, readPaths: new Set(), generateAppCalled: false, delegateCalled: false, batchNudged: false };
}

/** Pi 内建写工具的规范名（PI_TOOL_NAME_MAP 之后的形状）。 */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

/** UTF-8 字节数（与磁盘口径一致）。 */
function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** 路径字符串归一化：trim＋去尾斜杠（不解析文件系统——只做字符串层面）。 */
export function normalizeTrackedPath(path: string): string {
  return path.trim().replace(/\/+$/, '');
}

/** 输入里的路径参数（`file_path` 先于 `path`）。 */
export function trackedPathOf(args: TurnOutputToolArgs): string | undefined {
  const filePath = args.file_path;
  if (typeof filePath === 'string' && filePath.length > 0) return normalizeTrackedPath(filePath);
  const path = args.path;
  if (typeof path === 'string' && path.length > 0) return normalizeTrackedPath(path);
  return undefined;
}

/**
 * 一次写入的内容字节（口径见文件头注；三轮阻塞修正：以 **Pi SDK 0.73.1 的
 * 真实入参形状**为主）：
 *  - Write = `content` 字节数；
 *  - Edit = `edits[].newText` 之和（Pi 形状 `path + edits[{oldText,newText}]`，
 *    兼容顶层 `newText`）＋ `new_string`（Claude 通道形状，如有）；
 *  - MultiEdit = `edits[]` 内 newText/new_string 之和。
 */
export function writtenContentBytes(toolName: string, args: TurnOutputToolArgs): number {
  if (toolName === 'Write') {
    const content = args.content;
    return typeof content === 'string' ? utf8Bytes(content) : 0;
  }
  if (toolName === 'Edit') {
    return editNewTextBytes(args);
  }
  if (toolName === 'MultiEdit') {
    return editNewTextBytes(args);
  }
  return 0;
}

/** Edit/MultiEdit 的新文本字节：edits[].newText（Pi 形状）与顶层 newText 之和，兼容 new_string（Claude 形状）。 */
function editNewTextBytes(args: TurnOutputToolArgs): number {
  let total = 0;
  const edits = args.edits;
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      const shaped = edit as TurnOutputToolArgs;
      const newText = shaped.newText;
      if (typeof newText === 'string') total += utf8Bytes(newText);
      const newString = shaped.new_string;
      if (typeof newString === 'string') total += utf8Bytes(newString);
    }
  }
  const topLevelNewText = args.newText;
  if (typeof topLevelNewText === 'string') total += utf8Bytes(topLevelNewText);
  const topLevelNewString = args.new_string;
  if (typeof topLevelNewString === 'string') total += utf8Bytes(topLevelNewString);
  return total;
}

/**
 * 记录一次**成功**的写入观察（isError=false 才调用）：路径入集、内容字节
 * 累加。失败的写入不产生内容字节，不计。
 */
export function noteSuccessfulWrite(state: TurnOutputState, toolName: string, args: TurnOutputToolArgs): void {
  if (!WRITE_TOOLS.has(toolName)) return;
  const path = trackedPathOf(args);
  if (path) state.writtenPaths.add(path);
  state.writtenBytesTotal += writtenContentBytes(toolName, args);
}

/**
 * 记录一次成功的「读取类」观察（MS-01 口径，见文件头注）：Read 的文件
 * 路径、Ls 的目录参数、Bash 读动词命令的路径参数——都进 `readPaths`。
 */
/** 记录一次成功的读取（只计 `Read` 的文件路径；目录类工具不计）。\n * POO-533 线的窄口径计数器（POO-534 的 MS-01 宽口径见 noteReadishObservation）；
 * 仍导出以钉住窄口径语义，会话层当前只用宽口径。 */
export function noteSuccessfulRead(state: TurnOutputState, toolName: string, args: TurnOutputToolArgs): void {
  if (toolName !== 'Read') return;
  const path = trackedPathOf(args);
  if (path) state.readPaths.add(path);
}

export function noteReadishObservation(state: TurnOutputState, toolName: string, args: TurnOutputToolArgs): void {
  if (toolName === 'Read' || toolName === 'Ls') {
    const path = trackedPathOf(args);
    if (path) state.readPaths.add(path);
    return;
  }
  if (toolName === 'Bash') {
    const command = args.command;
    if (typeof command !== 'string' || command.length === 0) return;
    for (const path of bashReadPaths(command)) state.readPaths.add(path);
  }
}

/** Bash 读动词（保守清单——只收「读文件」的命令，不收写/网络/构建）。 */
const BASH_READ_VERBS = new Set(['cat', 'head', 'tail', 'less', 'more', 'wc', 'stat', 'file', 'strings', 'jq', 'grep', 'rg', 'awk', 'sed']);

/** 判断一个 token 是否像路径：含 / . ~ 或以常见文档扩展结尾。 */
function looksLikePath(token: string): boolean {
  if (token.includes('/') || token.startsWith('~') || token.startsWith('.')) return true;
  return /\.(md|txt|csv|xlsx|pdf|docx?|json|ya?ml|log|html?|tsv|pptx?|zip)$/i.test(token);
}

/**
 * 从一条 Bash 命令里提取「读动词」命中的路径参数（MS-01 口径）：命令按
 * && / ; / | / 子壳切段，每段的头一个非旗标 token 是动词；动词在保守清单
 * 里时，收该段的路径形参数（每段至多 8 个，防 find 类泛洪）。
 */
export function bashReadPaths(command: string): string[] {
  const paths = new Set<string>();
  for (const segment of command.split(/&&|;|\||\$\(/)) {
    const tokens = segment.trim().split(/\s+/).map(token => token.replace(/^["']|["']$/g, '')).filter(token => token.length > 0);
    const verbIndex = tokens.findIndex(token => !token.startsWith('-') && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
    if (verbIndex < 0) continue;
    const verb = tokens[verbIndex]!.replace(/^.*\//, '');
    if (!BASH_READ_VERBS.has(verb)) continue;
    let taken = 0;
    for (const token of tokens.slice(verbIndex + 1)) {
      if (token.startsWith('-')) continue;
      if (!looksLikePath(token)) continue;
      paths.add(normalizeTrackedPath(token));
      taken += 1;
      if (taken >= 8) break;
    }
  }
  return [...paths];
}

/**
 * F1（POO-534 真机 smoke-final）：delegate 的结算沿**同一条**工具结果带回
 * （`{"ok":true,"result":{"status":...}}`，isError=false），失败形态在
 * isError 通道不可见。一个 delegate 只有**成功交回**（completed / partial
 * 有产出）才算「已调用」——no_output / cancelled / timed_out 必须保持出场①
 * nudge 可触发（coral-thunder 回合：gatekeeper 失败后整轮自读 12 份的坏
 * 路径，根因即 `delegateCalled` 被无条件置位）。
 *
 * 信封形状不可辨识（非 JSON / 无 result.status / undefined）→ 保守按已
 * 调用（维持旧行为；未知形状反复 nudge 比静默自读更可接受）。
 */
export function delegateSettlementDelivered(resultText: string | undefined): boolean {
  if (resultText === undefined) return true;
  try {
    const parsed = JSON.parse(resultText) as { ok?: unknown; result?: { status?: unknown } } | null;
    if (!parsed || typeof parsed !== 'object') return true;
    if (parsed.ok === false) return false;
    const status = parsed.result?.status;
    if (typeof status !== 'string') return true;
    return status === 'completed' || status === 'partial';
  } catch {
    return true;
  }
}

/**
 * 够分量门槛：本回合写入内容字节合计 ≥ substantialOutputMinBytes，或调用
 * 过 `generate_app`。
 */
export function substantialOutputMet(state: TurnOutputState, substantialOutputMinBytes: number): boolean {
  if (state.generateAppCalled) return true;
  return state.writtenBytesTotal >= substantialOutputMinBytes;
}
