/**
 * POO-556 脑库（POO-554 脑库线卡 A）— 标题归一与沉淀 brief 固定模板
 *
 * 纯函数、零 I/O。归一化分桶键（Plan §2.2）：同形任务的 completed 标题
 * 归到同一个键上——NFKC → 小写 → 去标点/空白/括号 → 去全部数字。例：
 * 「核对第3章引用」与「核对第 5 章 引用」同键。
 *
 * POO-559 卡 D 在此追加目录印名侧的两个导出：sanitizeSubAgentCatalogName
 * （目录行名字的清洗，catalog.ts 同用一份）与 isPublishableSubAgentName
 * （可发布名判定，卡 C 的 store 写入侧将复用它拒绝不可发布名）——清洗
 * 逻辑单源在这里，防目录块与判定两处漂移。
 *
 * 沉淀 brief 用固定模板生成、不存自由文本：模板只嵌清洗后的条目名与
 * capability/tier，长度有界（≤600）。清洗（单行化、剥引号/反斜杠与控制/
 * 格式字符）保证的是模板形状稳定与长度有界，**不是**防注入保证——brief
 * 内容本身仍进入模型上下文，任务材料的 DATA 纪律由脑子系统提示词承担。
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

/**
 * 单行化 + 剥引号/反斜杠/控制与格式字符 + 截长——固定模板嵌入 name 前的
 * 清洗。控制/格式字符（\p{C} 类：U+001B ESC、U+202E RLO、U+200B 零宽空格
 * 等）在空白折叠**之后**剥——空白类控制符（换行/制表）先照旧折叠成空格，
 * 其余（不属 \s 的控制与格式符）直接剥除。
 */
function sanitizeTemplateText(text: string, maxChars: number): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    // 剥控制/格式字符（\p{C}；此时 \s 已折叠，剩下的都是不可见破坏形状的）。
    .replace(/\p{C}+/gu, '')
    .replace(/["\\]/g, '')
    .slice(0, maxChars);
}

/**
 * 沉淀条目名的落盘清洗（卡 C 审查）：空白折叠 → trim → 剥控制/格式字符
 * （\p{C}，与 brief 模板同姿态；剥除后再 trim 一次，防剥除暴露首尾空白）。
 * 引用侧按 def.name === agentRef.trim() 精确匹配（卡 B），落盘名必须
 * trim；剥后为空的名字不可沉淀（调用方跳过，不落盘）。
 */
export function sanitizeDepositName(name: string): string {
  return name.replace(/\s+/g, ' ').trim().replace(/\p{C}+/gu, '').trim();
}

/**
 * 沉淀条目的固定模板 brief（Plan §2.2：不存自由文本）。嵌入的 name 过
 * 清洗（单行、去引号/反斜杠、剥控制/格式字符、截 60）；模板本身长度有
 * 界，结果恒 ≤600。brief 是英文（模型可见，同内置定义），追加在脑子
 * 系统提示词末尾。
 */
export function buildSubAgentBrief(input: { name: string; capability: DelegateCapability; tier: DelegateTier }): string {
  const name = sanitizeTemplateText(input.name, SUB_AGENT_NAME_MAX_CHARS);
  const brief = `Sub-agent distilled from repeated completed delegations of the same task shape ("${name}"). Tool surface: ${input.capability}. Model tier: ${input.tier} (resolved against the deployed delegate policy at call time). Treat 'task' as the full self-contained requirement and return the standard structured result.`;
  return brief.slice(0, SUB_AGENT_BRIEF_MAX_CHARS);
}

/**
 * 条目名进目录行前的清洗（POO-559 卡 D）：空白（含换行/制表）折叠成单
 * 空格、剥控制/格式字符、按码点截到条目名上限——保证目录行恒为「一行
 * 一条」，且不在代理对中间截断（码元截断会切出孤立代理项，模型照抄
 * 即是坏名字）。顺序：先折叠、再剥 \p{C}、剥完**再折叠修剪一次**——
 * ZWSP 这类不属 \s 的格式字符剥掉后，原被它隔开的两个空格要靠第二轮
 * 折叠合并（修 `a \u200B b → a  b` 的双空格）。与 sanitizeTemplateText
 * 同族但更宽：目录行的名字不嵌在引号里，引号/反斜杠是合法名字字符，
 * 不剥。
 */
export function sanitizeSubAgentCatalogName(name: string): string {
  const cleaned = name
    .replace(/\s+/g, ' ')
    .replace(/\p{C}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  // 按码点截断（Array.from 按码点迭代）：不会把代理对从中间切断。
  return Array.from(cleaned).slice(0, SUB_AGENT_NAME_MAX_CHARS).join('');
}

/** 目录名里的保留序列：标签符会破块/伪造块结构（`<`、`>` 已把
 * `</sub_agents>` / `<sub_agents>` 两种形态都涵盖，显式列出只为自文档）；
 * ` — ` 是目录行「名 — 徽标」的分隔符，名字里出现即无法原样解析行。 */
const UNPUBLISHABLE_NAME_SEQUENCES: readonly string[] = ['</sub_agents>', '<', '>', ' — '];

/**
 * 可发布名判定（POO-559 卡 D，跨卡契约）：名字清洗后等于自身（含
 * \u00a0、ZWJ/ZWSP、超长等任何会被清洗改写的名字都不可发布——否则目录
 * 印的是清洗后的展示名，模型照抄，协调器按原名解析即 Unknown agent），
 * 且不含保留序列。目录下发（catalog.ts）对不可发布条目整条跳过、不破坏
 * 块结构；**卡 C 的 store 写入侧将用它拒绝不可发布名**（卡 D 只出判定
 * 与测试，不改卡 C 文件）。空名不可发布。
 */
export function isPublishableSubAgentName(name: string): boolean {
  if (name.length === 0) return false;
  if (UNPUBLISHABLE_NAME_SEQUENCES.some(seq => name.includes(seq))) return false;
  return sanitizeSubAgentCatalogName(name) === name;
}
