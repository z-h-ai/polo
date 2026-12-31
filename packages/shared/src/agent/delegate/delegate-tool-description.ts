/**
 * POO-608 — delegate 工具描述的官方清单段（纯函数，零 I/O）
 *
 * 裁决一（r2 ②）：官方条目的呈现改由 `delegate` 工具描述承载——描述按生
 * 效官方清单生成（C6 接线到两通道；本卡只交付生成函数）。在静态描述之后
 * 追加一段：段头、每条一行（与目录行共用 {@link formatSubAgentLine}——两
 * 处逐字节同源）、段尾固定文案；清单为空时输出防御句。只依赖
 * `library/catalog.ts` 和类型。
 */

import { formatSubAgentLine } from './library/catalog.ts';
import type { SubAgentDefinition } from './library/types.ts';

/** 段头（固定文案）。 */
const OFFICIAL_SECTION_HEADER = 'Named sub-agents (official; pass one as \'agent\'):';

/** 段尾（固定文案）：行格式的解读 + 工具面硬约束 + 只读加命令的行为指引。 */
const OFFICIAL_SECTION_FOOTER = 'Each line: name — model class (strong|fast) · tools — when to use it. A sub-agent can use ONLY the tools its line lists. A line that says "read-only plus shell" can inspect with commands (for example read-only git commands) but has no file-editing tools: when a change is needed, hand over the material itself and never ask it to modify files.';

/** 清单为空时的防御句（固定文案）：让模型按档位匿名派发，不要瞎猜名字。 */
const OFFICIAL_SECTION_EMPTY = 'Named sub-agents: none available — dispatch by tier.';

/** 生效官方清单的最小投影（SubAgentDefinition 的只读视图；顺序即展示顺序）。 */
export type DelegateOfficialRoster = readonly SubAgentDefinition[];

/**
 * 生成 delegate 工具描述：`base`（静态描述，取自 SESSION_TOOL_REGISTRY 里
 * delegate 的描述）之后追加官方清单段。清单非空＝段头 + 每条一行 +
 * 段尾；清单为空＝防御句。确定性：同输入恒同输出（C6 把清单签名进缓存
 * 键，依赖本函数的确定性）。
 *
 * @param base 静态描述文本（原样前置，本函数不改写一个字节）
 * @param roster 生效官方清单（顺序即展示顺序；调用方保证条目已过清洗与
 *   校验——下发条目由后台保证、兜底两条是代码常量）
 */
export function buildDelegateToolDescription(base: string, roster: DelegateOfficialRoster): string {
  const section = roster.length === 0
    ? OFFICIAL_SECTION_EMPTY
    : [OFFICIAL_SECTION_HEADER, ...roster.map(def => formatSubAgentLine(def)), OFFICIAL_SECTION_FOOTER].join('\n');
  return `${base}\n${section}`;
}
