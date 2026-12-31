/**
 * POO-553 — 脑子系统提示词的工具面声明句（纯函数，两处共用）。
 *
 * 调用方：
 * - server-core 的 buildBrainSystemPrompt（按请求档位装配——派发时的计划面）；
 * - pi-agent-server 的 delegate-run.ts（按 worker 实际授予面改写——app-sandbox
 *   策略门可能把 bash/write 降掉，POO-553 审查修复：降级不再静默，脑子提示词
 *   不得宣称它实际没有的工具）。
 *
 * POO-608：声明句的输入改为**七种内建工具的子集**（BrainToolKind[]）——工
 * 具面从三档套娃改为按清单装配后的单一来源。五个既有授予面（空、四读、四
 * 读加改写、全部、仅命令）的句子逐字节保留（现有运行路径字节不变）；其余
 * 清单组合用枚举句（已授予类别 + Not available here + 按需围栏句/命令句；
 * 含命令不含改写时追加固定尾句）。worker 侧定位声明句不再靠手抄清单，改为
 * 对全部 128 个子集程序化识别（{@link isBrainToolDisclosureLine}）。
 *
 * 围栏口径（owner 裁决）：文件围栏只约束文件工具；bash 档命令本身不受围栏、
 * 可联网。灾难命令判定（POO-425）在脑内以非交互形态保留。
 */

import { SUB_AGENT_TOOL_NAMES, type BrainToolKind } from './toolset.ts';

// 五个既有授予面的句子（逐字节保留——现有运行路径字节不变，差分金样钉住）。

/** 空（文件工具族整体不在，只剩数据源代理工具）。 */
const DISCLOSURE_NONE = 'You have NO file tools in this environment. Use ONLY the data-source tools you were given; report what you could not read directly instead of retrying.';

/** 四读（read/grep/find/ls 在手，无改写无命令）。 */
const DISCLOSURE_READ_ONLY = 'You may ONLY use the read-only tools you were given (read files, search, list directories, read connected data sources).';

/** 四读加改写（edit/write 在手，无命令）。 */
const DISCLOSURE_READ_WRITE = 'Use ONLY the tools you were given (read files, search, list directories, read connected data sources, and edit/write files). Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying.';

/** 全部（七件在手）。 */
const DISCLOSURE_ALL = 'Use ONLY the tools you were given (read files, search, list directories, read connected data sources, edit/write files, and shell commands). Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying. Shell commands run with the working directory as their cwd; the file fence binds the FILE tools only — commands themselves are not path-fenced and can reach anything the host user can, including the network.';

/** 仅命令（bash 在手，文件工具族不在）。 */
const DISCLOSURE_SHELL_ONLY = 'You have NO file tools in this environment. Use ONLY the shell and the data-source tools you were given; report what you could not read directly instead of retrying. Shell commands run with the working directory as their cwd.';

/**
 * 枚举句的固定尾句（POO-608，**只用于枚举句**——含命令、不含改写的清单
 * 组合；既有「仅命令」句逐字节保留、不追加）。
 */
const SHELL_WITHOUT_WRITE_TAIL = 'You have NO file-editing tools and must not change files by any means, shell commands included — use commands only to inspect (for example read-only git commands); if the task needs a change, report exactly what should change instead.';

/** 枚举句的围栏句（清单含改写时追加；与既有写句逐字同源）。 */
const FENCE_SENTENCE = 'Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying.';

/** 枚举句的命令句（清单含 bash 时追加；与既有全部句逐字同源）。 */
const SHELL_SENTENCE = 'Shell commands run with the working directory as their cwd; the file fence binds the FILE tools only — commands themselves are not path-fenced and can reach anything the host user can, including the network.';

/**
 * 枚举句（POO-608）：先列已授予类别和 `read connected data sources`，再列
 * `Not available here:`（缺失的内建名，按规范序），然后按是否有改写、是否有
 * 命令追加围栏句和命令句；含命令、不含改写时追加固定尾句。类别词与既有句
 * 同源：read→read files、grep/find→search、ls→list directories、edit/write→
 * edit files / write files / edit/write files、bash→shell commands。整句
 * 恒为**一行**（与既有声明句同构，amend 的逐行定位不受影响）。
 */
function enumerationDisclosureLine(kinds: readonly BrainToolKind[]): string {
  // 类别词序照 r1 计划模板 `(<已授予类别>, read connected data sources)`：
  // 先按规范序列已授予类别（read files / search / list directories /
  // edit files|write files|edit/write files / shell commands），数据源工具
  // 恒有，收尾。
  const granted: string[] = [];
  if (kinds.includes('read')) granted.push('read files');
  if (kinds.includes('grep') || kinds.includes('find')) granted.push('search');
  if (kinds.includes('ls')) granted.push('list directories');
  const hasEdit = kinds.includes('edit');
  const hasWrite = kinds.includes('write');
  if (hasEdit && hasWrite) granted.push('edit/write files');
  else if (hasEdit) granted.push('edit files');
  else if (hasWrite) granted.push('write files');
  if (kinds.includes('bash')) granted.push('shell commands');
  granted.push('read connected data sources');
  const missing = SUB_AGENT_TOOL_NAMES.filter(kind => !kinds.includes(kind));
  let line = `Use ONLY the tools you were given (${granted.join(', ')}). Not available here: ${missing.join(', ')}.`;
  if (hasEdit || hasWrite) line += ` ${FENCE_SENTENCE}`;
  if (kinds.includes('bash')) {
    line += ` ${SHELL_SENTENCE}`;
    // 含命令、不含改写：追加固定尾句（围栏句缺席——没有改写就没有围栏可言）。
    if (!hasEdit && !hasWrite) line += ` ${SHELL_WITHOUT_WRITE_TAIL}`;
  }
  return line;
}

/**
 * 脑子的工具面声明句（buildBrainSystemPrompt 的 toolLine 单一来源）。输入
 * 是七种内建工具的子集（规范序由本函数归一——未知名剔除）。五个既有授予
 * 面（空、四读、四读加改写、全部、仅命令）逐字节保留；其余组合用枚举句
 * ——句子如实收窄，绝不宣称没有的工具。
 */
export function brainToolDisclosureLine(input: { kinds: readonly BrainToolKind[] }): string {
  // 归一到规范序子集（未知名剔除——协议外名字不进声明句）；五个既有授予面
  // 按精确清单匹配（逐字节保留），其余组合走枚举句。
  const kinds = SUB_AGENT_TOOL_NAMES.filter(kind => input.kinds.includes(kind));
  switch (kinds.join(',')) {
    case '': return DISCLOSURE_NONE;
    case 'read,grep,find,ls': return DISCLOSURE_READ_ONLY;
    case 'read,grep,find,ls,edit,write': return DISCLOSURE_READ_WRITE;
    case 'read,grep,find,ls,edit,write,bash': return DISCLOSURE_ALL;
    case 'bash': return DISCLOSURE_SHELL_ONLY;
    default: return enumerationDisclosureLine(kinds);
  }
}

/**
 * POO-608：一行是否是声明句——对七种工具的全部 128 个子集程序化识别
 * （替换手抄的 knownPlannedLines：清单驱动后授予面不再只有五档，手抄清单
 * 会漏）。识别的是**整行**恰好等于某个子集的声明句；amend 追加的降级说明、
 * 枚举句尾注等其它行都不是任何子集的声明句，不会被误认。
 */
const disclosureLineCache: Set<string> = new Set<string>();
let disclosureCacheBuilt = false;
function allDisclosureLines(): ReadonlySet<string> {
  if (!disclosureCacheBuilt) {
    const total = 1 << SUB_AGENT_TOOL_NAMES.length; // 128
    for (let mask = 0; mask < total; mask++) {
      const kinds = SUB_AGENT_TOOL_NAMES.filter((_, i) => (mask & (1 << i)) !== 0);
      disclosureLineCache.add(brainToolDisclosureLine({ kinds }));
    }
    disclosureCacheBuilt = true;
  }
  return disclosureLineCache;
}

export function isBrainToolDisclosureLine(line: string): boolean {
  return allDisclosureLines().has(line);
}

/**
 * POO-553 审查修复（P2-9）：按 worker 的**实际授予清单**改写协调器下发的
 * 脑子系统提示词。POO-609（C2）起输入就是生效清单本身（七种内建工具的子
 * 集——worker 由 request.tools 经两道策略门算出，见 delegate-run.ts）；
 * C1 的过渡桥 kindsForGrantedSurface（三类开关 → 精确清单）随本卡删除。
 * 协调器的提示词里带一个工具面声明句（{@link brainToolDisclosureLine} 的
 * 产物，通常在第二行）；实际授予清单更窄时**原位替换**该声明句并追加一条
 * 降级说明——降级不再静默。授予清单与提示词声明一致、或提示词里没有可识
 * 别的声明句（外来提示词，无从可靠定位）时原样返回。
 */
const REDUCED_NOTE = 'Your requested tool surface was REDUCED by this environment\'s sandbox policy: the tools described above are ALL you have — do not attempt the missing kinds, and report what could not be done.';

/** 降级时追加在提示词最末（brief 之后）：brief 的能力描述按请求档位写成，
 * 环境降级后实际授予面更窄——在末尾显式压住，避免脑子照 brief 尝试缺失的
 * 工具（卡 B 审查 P2-1 的 worker 侧残留收口，POO-563）。 */
const DEGRADED_BRIEF_TAIL_NOTE = 'Finally: a capability brief above may describe broader tools than you actually have in this environment (for example running commands or editing files). Your real tool surface is exactly the tool list declared at the top — stay inside it, and say plainly what could not be done.';

export function amendBrainSystemPromptForGrantedSurface(
  systemPrompt: string,
  grantedKinds: readonly BrainToolKind[],
): { prompt: string; degraded: boolean } {
  const replacement = brainToolDisclosureLine({ kinds: grantedKinds });
  const lines = systemPrompt.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // 声明句原位替换（128 子集程序化识别——清单里的任意组合都能定位）。
    if (isBrainToolDisclosureLine(line)) {
      if (line === replacement) return { prompt: systemPrompt, degraded: false };
      lines[i] = replacement;
      lines.splice(i + 1, 0, REDUCED_NOTE);
      // 尾部澄清压住 brief：brief（任务简报）总在提示词末尾，降级说明必须
      // 排在它之后才生效——否则脑子先读到「有 shell」的 brief 再无修正。
      lines.push('');
      lines.push(DEGRADED_BRIEF_TAIL_NOTE);
      return { prompt: lines.join('\n'), degraded: true };
    }
  }
  // 无可识别声明句（单行/外来提示词）：不替换——不得对未知形状瞎改。
  return { prompt: systemPrompt, degraded: false };
}
