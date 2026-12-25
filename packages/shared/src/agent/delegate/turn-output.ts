/**
 * POO-534 — 回合产出记账（够分量门槛与出场① 判定的输入），纯函数。
 *
 * worker（session-server 的工具包装层）与测试共用同一口径：
 *  - 写入字节（阻塞 2 修正口径）：按**本回合实际写入的内容字节**累计，不
 *    取文件盘上大小——≥4KB 文件改一行只算一行的新文本（NP-16 不误伤）。
 *    Write 按 `content` 字节数；Edit/MultiEdit 按 `new_string`（整段新文本）
 *    字节数累加；每次成功写入累加（同一文件多次写入求和）。Bash 等命令
 *    产出的文件**不在本口径内**（无内容字节可取）——已知局限，归验收观察。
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

/** 一次写入的内容字节（口径见文件头注）：Write=content；Edit/MultiEdit=new_string 之和。 */
export function writtenContentBytes(toolName: string, args: TurnOutputToolArgs): number {
  if (toolName === 'Write') {
    const content = args.content;
    return typeof content === 'string' ? utf8Bytes(content) : 0;
  }
  if (toolName === 'Edit') {
    const newString = args.new_string;
    return typeof newString === 'string' ? utf8Bytes(newString) : 0;
  }
  if (toolName === 'MultiEdit') {
    const edits = args.edits;
    if (!Array.isArray(edits)) return 0;
    let total = 0;
    for (const edit of edits) {
      const newString = (edit as TurnOutputToolArgs).new_string;
      if (typeof newString === 'string') total += utf8Bytes(newString);
    }
    return total;
  }
  return 0;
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

/** 记录一次成功的读取（只计 `Read` 的文件路径；目录类工具不计）。 */
export function noteSuccessfulRead(state: TurnOutputState, toolName: string, args: TurnOutputToolArgs): void {
  if (toolName !== 'Read') return;
  const path = trackedPathOf(args);
  if (path) state.readPaths.add(path);
}

/**
 * 够分量门槛：本回合写入内容字节合计 ≥ substantialOutputMinBytes，或调用
 * 过 `generate_app`。
 */
export function substantialOutputMet(state: TurnOutputState, substantialOutputMinBytes: number): boolean {
  if (state.generateAppCalled) return true;
  return state.writtenBytesTotal >= substantialOutputMinBytes;
}
