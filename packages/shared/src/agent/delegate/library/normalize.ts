/**
 * POO-556 脑库（POO-554 脑库线卡 A）— 标题归一与沉淀 brief 固定模板
 *
 * 纯函数、零 I/O。归一化分桶键（Plan §2.2）：同形任务的 completed 标题
 * 归到同一个键上——NFKC → 小写 → 去标点/空白/括号 → 去全部数字。例：
 * 「核对第3章引用」与「核对第 5 章 引用」同键。
 *
 * POO-559 卡 D 在此追加目录印名侧的两个导出：sanitizeSubAgentCatalogName
 * （目录行名字的清洗，catalog.ts 同用一份）与 isPublishableSubAgentName
 * （可发布名判定；store 写入侧在 saveDeposit 用它把不可发布名数据态跳过，
 * catalog 下发侧用它整条跳过不可发布条目）——清洗逻辑单源在这里，防目
 * 录块与判定两处漂移。
 *
 * 沉淀 brief 用固定模板生成、不存自由文本：模板只嵌清洗后的条目名与
 * capability/tier，长度有界（≤600）。清洗（单行化、剥引号/反斜杠与控制/
 * 格式字符）保证的是模板形状稳定与长度有界，**不是**防注入保证——brief
 * 内容本身仍进入模型上下文，任务材料的 DATA 纪律由脑子系统提示词承担。
 */

import { type DelegateCapability, type DelegateTier } from '../contract.ts';
// R3 复审回炉：保留名缺省兜底收口 fail-closed——本模块单向引用
// builtin-agents（叶子模块，只引 types/toolset，不再回引本模块，不成环），
// 用它的内置名做缺省兜底；保留名比较仍单源在本模块（normalizeTitleKey
// 就在这里）。
import { BUILTIN_SUB_AGENT_NAMES } from './builtin-agents.ts';
import { SUB_AGENT_TOOL_NAME_SET, SUB_AGENT_TOOL_NAMES, type BrainToolKind } from '../toolset.ts';
import {
  SUB_AGENT_BRIEF_FREE_MAX_CHARS,
  SUB_AGENT_BRIEF_MAX_CHARS,
  SUB_AGENT_DESCRIPTION_MAX_CHARS,
  SUB_AGENT_NAME_MAX_CHARS,
  type SubAgentDefinition,
  type SubAgentToolSelection,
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
 * 名字是否撞保留名（按名字归一键比较，NFKC/小写/去标点空白后相等即保留
 * ——沉淀引擎与存储层用它拒绝同名的沉淀与解析；POO-608 起草稿校验
 * validateSubAgentDraft 也用它挡自建条目撞官方名）。内置引用解析本身
 * 不走这里（协调器按定义的原始名字精确匹配）。
 *
 * POO-608：第二参＝**生效官方清单**的名字（官方下发条目的保留名面）；传
 * 了生效清单时以它为准（下发清单是生效事实——清单与兜底的并集由调用方
 * 决定，本函数只比较传入的名字集）。第三参＝官方清单未传时的**兜底名单**，
 * 缺省 `BUILTIN_SUB_AGENT_NAMES`（内置两条，fail-closed：不传任何名单时
 * 「探查」「通用」仍判保留）。
 *
 * POO-608 R3（审查）与复审回炉：比较单源搬到本模块（normalizeTitleKey
 * 就在这里），环已解——builtin-agents.ts 回归纯数据（不再导出本函数与
 * NAME_KEYS），本模块单向引用它取缺省兜底（叶子模块，不成环）。
 */
export function isReservedSubAgentName(
  name: string,
  officialNames?: readonly string[],
  fallbackNames: readonly string[] = BUILTIN_SUB_AGENT_NAMES,
): boolean {
  const key = normalizeTitleKey(name);
  if (key.length === 0) return false;
  if (officialNames !== undefined) {
    return officialNames.some(official => normalizeTitleKey(official) === key);
  }
  return fallbackNames.some(fallback => normalizeTitleKey(fallback) === key);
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
 * 沉淀条目名的落盘清洗（卡 C 审查；D 复查收口补幂等）：空白折叠 → trim
 * → 剥控制/格式字符（\p{C}，与 brief 模板同姿态）→ **剥除后再折叠 trim
 * 一次**——ZWSP 这类不属 \s 的格式符剥掉后，原被它隔开的两个空格要靠
 * 第二轮折叠合并（`a \u200B b` 一次清洗即 `a b`，不再要两次）。因此本
 * 函数幂等：清洗两次结果恒等于清洗一次，落盘名必是清洗的不动点（不会
 * 带着会被目录清洗再改写的脏形入库）。引用侧按 def.name ===
 * agentRef.trim() 精确匹配（卡 B），落盘名必须 trim；剥后为空的名字不可
 * 沉淀（调用方跳过，不落盘）。
 */
export function sanitizeDepositName(name: string): string {
  return name
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\p{C}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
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
 * 可发布名判定（POO-559 卡 D，跨卡契约；D 复查收口统一长度口径）：长度
 * 按**码元**（String.length）计——与 contract.ts 引用侧的 agent 名上限
 * 同口径（超限名在解析层就会被拒，目录若下发、模型照抄必被拒；60 码点
 * 最长可占 120 码元，按码点放行会造成「目录有、引用拒」的缺口）；不含
 * 保留序列；名字清洗后等于自身（含 \u00a0、ZWJ/ZWSP 等任何会被清洗改写
 * 的名字都不可发布——否则目录印的是清洗后的展示名，模型照抄，协调器按
 * 原名解析即 Unknown agent）。消费方两处口径一致：目录下发（catalog.ts）
 * 对不可发布条目整条跳过、不破坏块结构；store 写入侧（saveDeposit）对
 * 不可发布名数据态跳过、不沉淀（沉淀了也进不了目录，白占条目）。空名
 * 不可发布。
 */
export function isPublishableSubAgentName(name: string): boolean {
  if (name.length === 0) return false;
  // 码元口径与 contract.ts 的 DELEGATE_AGENT_NAME_MAX_CHARS 校验一致。
  if (name.length > SUB_AGENT_NAME_MAX_CHARS) return false;
  if (UNPUBLISHABLE_NAME_SEQUENCES.some(seq => name.includes(seq))) return false;
  return sanitizeSubAgentCatalogName(name) === name;
}

// ============================================================
// POO-608 — 定义面新形状的纯函数（清洗 / 清单派生 / 可见性 / 草稿校验）
// ============================================================

/**
 * 「一句话说明」（description）的落盘清洗（POO-608，与 polo-admin 的 A1
 * 副本共用同一把尺——契约向量见 contract-vectors.ts，两边钉同一个
 * sha256）。五步：① `\s+` 折成单空格；② 剥 `\p{C}+`；③ 再折叠空白并
 * trim；④ 按**码点**截到 120（码元截断会切出孤立代理项）；⑤ 截断后再
 * trim——截断可能恰好落在空格上（`精`×119 + ` 说明说明` 截到 120 码点
 * 恰以空格收尾），⑤ 把它去掉，否则要清洗两次才到不动点。清洗后为空或
 * 含 `<`、`>` 一律拒（`<`、`>` 能伪造 `</sub_agents>`；空值无意义）；
 * 引号、反斜杠、` — ` 是合法字符，不剥。幂等：客户端解析时再清洗一次
 * 结果不变（存的就是发的，后台落盘清洗后的值）；向量
 * cjk/latin-truncation-lands-on-space 两条钉住这条截断边界。
 */
export type SubAgentDescriptionClean =
  | { ok: true; value: string }
  | { ok: false; reason: 'description_required' | 'description_forbidden_chars' };

export function cleanSubAgentDescription(input: string): SubAgentDescriptionClean {
  // ① 折空白（\s 含 NBSP/换行/制表）；② 剥控制与格式字符（此时 \s 已折叠，
  // 剩下的都是不可见破坏形状的）。
  const stripped = input.replace(/\s+/g, ' ').replace(/\p{C}+/gu, '');
  // ③ 剥完再折叠修剪一次（ZWSP 这类不属 \s 的格式符剥掉后，原被它隔开的
  // 两个空格要靠第二轮折叠合并）；④ 按码点截断（不切代理对）；⑤ 截断后
  // 再 trim（截断落在空格上时去尾空白——幂等收口，R1 审查）。
  const value = Array.from(stripped.replace(/\s+/g, ' ').trim())
    .slice(0, SUB_AGENT_DESCRIPTION_MAX_CHARS)
    .join('')
    .trim();
  if (!value) return { ok: false, reason: 'description_required' };
  if (value.includes('<') || value.includes('>')) return { ok: false, reason: 'description_forbidden_chars' };
  return { ok: true, value };
}

/**
 * POO-608：定义的工具面 → 生效内建清单（按 {@link SUB_AGENT_TOOL_NAMES}
 * 规范序）。`{mode:'all'}`＝七件全选（数据源工具照旧恒有，不在此列）；
 * `custom` 按 names 过滤——去重（includes 天然去重）、排规范序、未知名剔除
 * （fail-closed：协议外名字绝不因出现在清单里就变成脑子工具）。
 */
export function resolveSubAgentToolKinds(tools: SubAgentToolSelection): BrainToolKind[] {
  if (tools.mode === 'all') return [...SUB_AGENT_TOOL_NAMES];
  return SUB_AGENT_TOOL_NAMES.filter(kind => tools.names.includes(kind));
}

/**
 * POO-608：工具清单 → 派生 capability（不再存两份真相）：含 `bash` 为
 * 'bash'；含 `edit`/`write` 为 'write'；否则 'read'。显式传 capability 与
 * 派生值不符照旧拒（协调器比对，C2 接线）。
 */
export function deriveDelegateCapabilityFromTools(tools: SubAgentToolSelection): DelegateCapability {
  const kinds = resolveSubAgentToolKinds(tools);
  if (kinds.includes('bash')) return 'bash';
  if (kinds.includes('edit') || kinds.includes('write')) return 'write';
  return 'read';
}

/**
 * POO-608：计划/询问模式（isDelegateReadOnlyGate 为真）的清单剥除——从
 * 生效清单里去掉 edit/write/bash，其余不动，**结果可以为空**（只紧不松：
 * 一个只勾了命令的条目在受限模式下不应自动获得读工具）。
 */
export function stripDelegateWriteShellTools(tools: SubAgentToolSelection): BrainToolKind[] {
  return resolveSubAgentToolKinds(tools).filter(kind => kind !== 'edit' && kind !== 'write' && kind !== 'bash');
}

/**
 * POO-608：可见性只看 source（②工程决定表第 3 条，与 brainLibrary.deposit
 * 开关解耦）：`builtin` / `delivered` 恒可见；`user` 且未停用可见；
 * `deposit`（旧沉淀，v1 按账号分文件的旧行）一律不可见——旧文件只读不改
 * 不显示、不可引用。
 */
export function isSubAgentVisible(def: Pick<SubAgentDefinition, 'source' | 'enabled'>): boolean {
  if (def.source === 'builtin' || def.source === 'delivered') return true;
  if (def.source === 'user') return def.enabled !== false;
  return false;
}

/**
 * 草稿校验的 issue（field + 闭合 reason 词表，与 C5a RPC 的 issues[] 同形）。
 * POO-610 C3 审查（R3）：词表补两个闭合 reason——`tools_unknown`（清单非空
 * 但往返不过：重复名等——`tools_empty` 只表「空/剔空」，语义不同）与
 * `tier_unknown`（tier 不在 {@link DELEGATE_TIERS} 词表内，草稿尺原本不查
 * tier，field 随之扩 `'tier'`）；判定在 user-store 写侧落盘前的读侧同款
 * 往返（parseUserAgentRow），不过即拒、不落盘。
 */
export interface SubAgentDraftIssue {
  field: 'name' | 'description' | 'brief' | 'tools' | 'tier';
  reason:
    | 'name_required'
    | 'name_too_long'
    | 'name_unpublishable'
    | 'description_required'
    | 'description_too_long'
    | 'description_forbidden_chars'
    | 'brief_required'
    | 'brief_too_long'
    | 'tools_empty'
    | 'tools_unknown'
    | 'tier_unknown'
    | 'reserved_name'
    | 'duplicate_name';
}

/**
 * POO-608：用户自建条目草稿的整份校验（C3 user-store 写入前、C5b 渲染层
 * 发请求前共用；字段级失败走结果里的 issues[]，不走错误码）。逐字段独立
 * 判定（一处不合规不掩盖另一处）；`reserved_name` / `duplicate_name` 需要
 * 跨条目上下文，经 context 传入：`officialNames`＝生效官方清单的名字
 * （传了以它为准），`fallbackNames`＝官方清单未传时的兜底名单（缺省内置
 * 两条——不传任何名单也判保留，fail-closed），`takenNames`＝其它自建
 * 条目的名字（精确比较）。通过时返回空数组。
 */
export function validateSubAgentDraft(
  draft: {
    name: string;
    description: string;
    brief: string;
    tools: SubAgentToolSelection;
  },
  context?: {
    officialNames?: readonly string[];
    fallbackNames?: readonly string[];
    takenNames?: readonly string[];
  },
): SubAgentDraftIssue[] {
  const issues: SubAgentDraftIssue[] = [];
  const name = typeof draft.name === 'string' ? draft.name : '';
  if (!name.trim()) {
    issues.push({ field: 'name', reason: 'name_required' });
  } else {
    // 名字：码元口径（与引用侧同尺）超限先报；其余按可发布名判定
    // （清洗会改写或含保留序列的名字不可发布——否则目录印名与解析漂移）。
    if (name.length > SUB_AGENT_NAME_MAX_CHARS) issues.push({ field: 'name', reason: 'name_too_long' });
    else if (!isPublishableSubAgentName(name)) issues.push({ field: 'name', reason: 'name_unpublishable' });
    // fail-closed：officialNames/fallbackNames 都不传时由参数缺省兜底内置两条。
    if (isReservedSubAgentName(name, context?.officialNames, context?.fallbackNames)) issues.push({ field: 'name', reason: 'reserved_name' });
    if (context?.takenNames?.includes(name)) issues.push({ field: 'name', reason: 'duplicate_name' });
  }
  // 一句话说明：跑清洗（五步单源），拒收两类；too_long 是防御分支——清洗
  // 第 ④⑤ 步按码点截到 120 并去尾空白，正常路径不可达，保留在词表里供跳
  // 过清洗的调用方兜底（fail-closed）。
  const cleaned = cleanSubAgentDescription(typeof draft.description === 'string' ? draft.description : '');
  if (!cleaned.ok) {
    issues.push({ field: 'description', reason: cleaned.reason });
  } else if (Array.from(cleaned.value).length > SUB_AGENT_DESCRIPTION_MAX_CHARS) {
    issues.push({ field: 'description', reason: 'description_too_long' });
  }
  // 做法说明（自由文本 brief，≤8000 码点——沉淀模板的 600 上限不适用）。
  const brief = typeof draft.brief === 'string' ? draft.brief : '';
  if (!brief.trim()) issues.push({ field: 'brief', reason: 'brief_required' });
  else if (Array.from(brief).length > SUB_AGENT_BRIEF_FREE_MAX_CHARS) issues.push({ field: 'brief', reason: 'brief_too_long' });
  // 工具面：custom 空清单（含未知名剔空）不合法；all 恒合法。
  if (draft.tools?.mode === 'custom') {
    const names = Array.isArray(draft.tools.names) ? draft.tools.names : [];
    if (names.length === 0 || !names.every(n => SUB_AGENT_TOOL_NAME_SET.has(n))) {
      issues.push({ field: 'tools', reason: 'tools_empty' });
    }
  } else if (draft.tools?.mode !== 'all') {
    issues.push({ field: 'tools', reason: 'tools_empty' });
  }
  return issues;
}
