/**
 * POO-553 审查修复（P1-3，owner 裁决）——脑内 bash 的非交互权限面（两通
 * 道共用一份）：灾难命令判定（命中即拒）＋凭据清洗（非交互过滤）。
 *
 * owner 裁决口径（POO-425 在脑内的保留形态）：完全访问也要确认——但脑子
 * 无 UI 不能弹卡，需确认即拒并给清晰错误，脑子自行调整。灾难命令判定
 * **复用主会话那份** {@link detectCatastrophicCommand}（同一名单与匹配，
 * 不重写名单）；凭据清洗复用主会话的 {@link sanitizeShellToolInput}
 * （非交互过滤：命令前缀注入 allowlist scrub）。命令本身不受文件围栏
 * （围栏只约束文件工具）。
 *
 * 本模块不依赖任何通道 SDK（Claude 通道 claude-agent.ts 与 Pi 通道
 * delegate-run.ts 都从这里进）。
 */

import { homedir } from 'node:os';
import { lstatSync, realpathSync } from 'node:fs';
import { detectCatastrophicCommand, type CatastrophicHit, type StatFn } from '../core/catastrophic-command.ts';
import { sanitizeShellToolInput } from '../tool-env-sanitizer.ts';

/** catastrophic-command 的 stat 探针（照 pre-tool-use.ts 的 statPathKind）。 */
const brainStatPathKind: StatFn = (absPath: string): 'dir' | 'file' | 'missing' | null => {
  try {
    const stats = lstatSync(absPath);
    if (stats.isDirectory()) return 'dir';
    if (stats.isFile()) return 'file';
    return 'missing';
  } catch {
    return null;
  }
};

let cachedBrainHomePaths: { home: string; homeReal?: string } | null = null;

/** Home directory（plus its realpath when the two spellings differ）——worker 子进程/主进程各有一份缓存。 */
function brainHomePaths(): { home: string; homeReal?: string } | null {
  if (cachedBrainHomePaths) return cachedBrainHomePaths;
  let home = '';
  try {
    home = homedir();
  } catch {
    return null;
  }
  if (!home) return null;
  let homeReal: string | undefined;
  try {
    const real = realpathSync(home);
    if (real && real !== home) homeReal = real;
  } catch {
    homeReal = undefined;
  }
  cachedBrainHomePaths = { home, ...(homeReal ? { homeReal } : {}) };
  return cachedBrainHomePaths;
}

/**
 * 脑内 bash 命令的灾难命令判定（主会话同一份检测器；探测失败按不命中
 * 处理——fail-open 与主会话同一纪律）。无 home 可用（极端环境）时直接
 * 不命中。
 */
export function detectBrainCatastrophicCommand(command: string, cwd: string): CatastrophicHit | null {
  if (typeof command !== 'string' || !command.trim()) return null;
  const paths = brainHomePaths();
  if (!paths) return null;
  try {
    return detectCatastrophicCommand(command, {
      platform: process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin',
      home: paths.home,
      ...(paths.homeReal ? { homeReal: paths.homeReal } : {}),
      cwd,
      stat: brainStatPathKind,
    });
  } catch {
    // 检测器任何异常按不命中（主会话同款 fail-open；检测不是安全边界）。
    return null;
  }
}

/** 脑内 bash 命令的护栏判定结果：拒绝（带理由）或放行（可带清洗后命令）。 */
export interface BrainBashGuardVerdict {
  /** 非空＝拒绝（灾难命令命中；脑内非交互：需确认即拒）。 */
  deny?: string;
  /** 放行且凭据清洗改写了命令时：清洗后的完整命令（调用方写回参数）。 */
  scrubbedCommand?: string;
}

/**
 * 脑内 bash 命令的非交互权限面（两通道同一份）：
 * 1. 灾难命令判定命中 → `deny`（清晰错误文本，脑子自行调整）；
 * 2. 放行 → `scrubbedCommand`（credentialIsolation 开启时经
 *    sanitizeShellToolInput 注入 allowlist scrub 前缀；未开启时原样）。
 */
export function guardBrainBashCommand(command: string, cwd: string, credentialIsolation: boolean): BrainBashGuardVerdict {
  if (typeof command === 'string' && command.trim()) {
    const hit = detectBrainCatastrophicCommand(command, cwd);
    if (hit) {
      return {
        deny: `DELEGATE_BASH_CATASTROPHIC_DENIED: ${hit.reasonZh} (rule ${hit.ruleId}). This command requires user confirmation and a delegate brain has no UI — it is DENIED. Adjust your approach (a safer command or a different route) and continue.`,
      };
    }
  }
  if (credentialIsolation) {
    const sanitized = sanitizeShellToolInput('Bash', { command }, true);
    const next = typeof sanitized.command === 'string' ? sanitized.command : command;
    if (next !== command) return { scrubbedCommand: next };
  }
  return {};
}
