/**
 * POO-556 脑库（POO-554 脑库线卡 A）— 标题归一与沉淀 brief 固定模板
 *
 * 纯函数、零 I/O。归一化分桶键（Plan §2.2）：同形任务的 completed 标题
 * 归到同一个键上——NFKC → 小写 → 去标点/空白/括号 → 去全部数字。例：
 * 「核对第3章引用」与「核对第 5 章 引用」同键。
 *
 * 沉淀 brief 用固定模板生成、不存自由文本（防注入通道）：模板只嵌清洗
 * 后的条目名与 capability/tier，长度有界（≤600）。
 */

import { type DelegateCapability, type DelegateTier } from '../contract.ts';
import {
  SUB_AGENT_BRIEF_MAX_CHARS,
  SUB_AGENT_NAME_MAX_CHARS,
} from './types.ts';

/**
 * 分桶键归一：NFKC → 小写 → 去掉全部非字母非数字字符（标点、空白、
 * 各类括号一并清掉）→ 去掉全部数字。全数字/全标点的退化输入归一为
 * 空串——调用方（沉淀引擎，卡 C）把空键当不可分桶处理。
 * 确定性：同输入恒同输出（无随机、无时间、无环境依赖）。
 */
export function normalizeTitleKey(title: string): string {
  const nfkc = title.normalize('NFKC').toLowerCase();
  // 去标点/空白/括号：只保留 Unicode 字母与数字。
  const lettersAndDigits = nfkc.replace(/[^\p{L}\p{N}]+/gu, '');
  // 去全部数字。
  return lettersAndDigits.replace(/\p{N}+/gu, '');
}

/** 单行化 + 去引号/反斜杠 + 截长——固定模板嵌入 name 前的清洗。 */
function sanitizeTemplateText(text: string, maxChars: number): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/["\\]/g, '')
    .slice(0, maxChars);
}

/**
 * 沉淀条目的固定模板 brief（Plan §2.2：不存自由文本，防注入通道）。
 * 嵌入的 name 过清洗（单行、去引号/反斜杠、截 60）；模板本身长度有界，
 * 结果恒 ≤600。brief 是英文（模型可见，同内置定义），追加在脑子系统
 * 提示词末尾。
 */
export function buildSubAgentBrief(input: { name: string; capability: DelegateCapability; tier: DelegateTier }): string {
  const name = sanitizeTemplateText(input.name, SUB_AGENT_NAME_MAX_CHARS);
  const brief = `Sub-agent distilled from repeated completed delegations of the same task shape ("${name}"). Tool surface: ${input.capability}. Model tier: ${input.tier} (resolved against the deployed delegate policy at call time). Treat 'task' as the full self-contained requirement and return the standard structured result.`;
  return brief.slice(0, SUB_AGENT_BRIEF_MAX_CHARS);
}
