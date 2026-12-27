/**
 * POO-553 — 脑子系统提示词的工具面声明句（纯函数，两处共用）。
 *
 * 调用方：
 * - server-core 的 buildBrainSystemPrompt（按请求档位装配——派发时的计划面）；
 * - pi-agent-server 的 delegate-run.ts（按 worker 实际授予面改写——app-sandbox
 *   策略门可能把 bash/write 降掉，POO-553 审查修复：降级不再静默，脑子提示词
 *   不得宣称它实际没有的工具）。
 *
 * 围栏口径（owner 裁决）：文件围栏只约束文件工具；bash 档命令本身不受围栏、
 * 可联网。灾难命令判定（POO-425）在脑内以非交互形态保留。
 */

/** 实际授予面的三类开关（worker 侧 = 策略门的真值；协调器侧 = 档位的计划值）。 */
export interface BrainGrantedSurface {
  /** 读文件/搜索/列目录（read/grep/find/ls 或 SDK 对应物）在手。 */
  fileRead: boolean;
  /** 界内写（edit/write）在手。 */
  fileWrite: boolean;
  /** shell（bash）在手。 */
  shell: boolean;
}

/**
 * 脑子的工具面声明句（buildBrainSystemPrompt 的 toolLine 单一来源）。按
 * 实际授予面从宽到窄选句；授予面比档位窄时句子如实收窄——绝不宣称没有的
 * 工具。
 */
export function brainToolDisclosureLine(granted: BrainGrantedSurface): string {
  if (granted.shell && granted.fileWrite) {
    return 'Use ONLY the tools you were given (read files, search, list directories, read connected data sources, edit/write files, and shell commands). Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying. Shell commands run with the working directory as their cwd; the file fence binds the FILE tools only — commands themselves are not path-fenced and can reach anything the host user can, including the network.';
  }
  if (granted.shell) {
    // bash 在手而文件工具不在（app-sandbox 关文件工具族）：shell 仍在。
    return 'You have NO file tools in this environment. Use ONLY the shell and the data-source tools you were given; report what you could not read directly instead of retrying. Shell commands run with the working directory as their cwd.';
  }
  if (granted.fileWrite) {
    return 'Use ONLY the tools you were given (read files, search, list directories, read connected data sources, and edit/write files). Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying.';
  }
  if (granted.fileRead) {
    return 'You may ONLY use the read-only tools you were given (read files, search, list directories, read connected data sources).';
  }
  // 文件工具族整体不在（app-sandbox 且 enableFileSandboxTools=false）：只剩
  // 数据源代理工具——句子按此收窄，不宣称文件读取。
  return 'You have NO file tools in this environment. Use ONLY the data-source tools you were given; report what you could not read directly instead of retrying.';
}

/**
 * POO-553 审查修复（P2-9）：按 worker 的**实际授予面**改写协调器下发的脑
 * 子系统提示词。协调器的提示词里带一个工具面声明句
 * （{@link brainToolDisclosureLine} 的产物，通常在第二行）；实际授予面更
 * 窄时**原位替换**该声明句并追加一条降级说明——降级不再静默。授予面与
 * 计划一致、或提示词里没有可识别的声明句（外来提示词，无从可靠定位）时
 * 原样返回。
 */
const REDUCED_NOTE = 'Your requested tool surface was REDUCED by this environment\'s sandbox policy: the tools described above are ALL you have — do not attempt the missing kinds, and report what could not be done.';

/** 降级时追加在提示词最末（brief 之后）：brief 的能力描述按请求档位写成，
 * 环境降级后实际授予面更窄——在末尾显式压住，避免脑子照 brief 尝试缺失的
 * 工具（卡 B 审查 P2-1 的 worker 侧残留收口，POO-563）。 */
const DEGRADED_BRIEF_TAIL_NOTE = 'Finally: a capability brief above may describe broader tools than you actually have in this environment (for example running commands or editing files). Your real tool surface is exactly the tool list declared at the top — stay inside it, and say plainly what could not be done.';

export function amendBrainSystemPromptForGrantedSurface(
  systemPrompt: string,
  granted: BrainGrantedSurface,
): { prompt: string; degraded: boolean } {
  const replacement = brainToolDisclosureLine(granted);
  const knownPlannedLines = [
    brainToolDisclosureLine({ fileRead: true, fileWrite: false, shell: false }),
    brainToolDisclosureLine({ fileRead: true, fileWrite: true, shell: false }),
    brainToolDisclosureLine({ fileRead: true, fileWrite: true, shell: true }),
    brainToolDisclosureLine({ fileRead: false, fileWrite: false, shell: false }),
    brainToolDisclosureLine({ fileRead: false, fileWrite: false, shell: true }),
  ];
  const lines = systemPrompt.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // 声明句原位替换（提示词里是另一个授予面的声明句 → 授予面收窄）。
    if (knownPlannedLines.includes(line)) {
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

/** 请求档位 → 计划授予面（协调器装配提示词用；降级前）。 */
export function grantedSurfaceForCapability(capability: 'read' | 'write' | 'bash'): BrainGrantedSurface {
  return {
    fileRead: true,
    fileWrite: capability !== 'read',
    shell: capability === 'bash',
  };
}
