/**
 * POO-533 换脑底座 — delegate 行的展示投影（M11，RC-04/RC-05）
 *
 * 所有「把 delegate 消息打印出来」的路径一律走这个投影：输出只有条目名
 * 与状态，**不含** tier、model、reason、cost、token 数（这些是协议/内部
 * 数据，界面上任何地方不出现）。ActivityGroupRow 的 delegate 变体、
 * formatToolInput、打开详情、导出、转录，对 delegate 父条目都只消费它，
 * 不直接读 toolInput。分享页（apps/viewer 复用生产的 TurnCard）走同一条
 * 路径。
 *
 * 本文件不得依赖 @polo-ai/shared 的新子路径（packages/ui 只经已导出的
 * 子路径引用 shared）——投影是纯函数，输入就是活动对象的原样字段。
 */

/** 投影需要的最小活动形状（TurnCard 的 ActivityItem 的子集）。 */
export interface DelegateDisplayActivity {
  toolName?: string;
  toolInput?: Record<string, unknown> | null;
  status?: string;
}

/**
 * 步骤行徽标的种类（POO-536，r2 定案 W7-a：逐次换脑「子智能体」、交付前
 * 核一遍「核对」，按条目的 kind 取文案键）。取值对应内部记录 kind 词表
 * （DelegateLogKind）里会以 delegate 父条目出现在步骤列表的那两种；
 * `call_llm` 不产生 delegate 父条目，不在其中。
 */
export type DelegateDisplayKind = 'delegate' | 'pre_deliver_check';

/** 出场② 的父条目标记（出场② 编排写入合成父条目的 toolInput；其余一律按逐次换脑渲染）。 */
const PRE_DELIVER_CHECK_KIND = 'pre_deliver_check';

/** 投影输出：只有条目名、状态与徽标种类——不含 tier、model、reason、cost、token。 */
export interface DelegateDisplay {
  title: string;
  status: 'running' | 'completed' | 'error' | 'pending' | (string & {});
  /** 徽标种类：逐次换脑用 delegateBadge、交付前核对用 delegateVerifyBadge。 */
  kind: DelegateDisplayKind;
}

/** 两个通道拼写（Claude 裸名 / Pi 的 mcp__session__ 前缀）。 */
export function isDelegateActivity(activity: DelegateDisplayActivity | undefined | null): boolean {
  const name = activity?.toolName
  return name === 'delegate' || name === 'mcp__session__delegate';
}

/**
 * 构建投影。非 delegate 活动返回 undefined（调用方走原路径）。
 * 徽标文案不在这里（界面按 kind 取 i18n 键渲染）；时长与 token 不投影
 * （口径是不显示，没有另造数据源）。kind 只认 `pre_deliver_check` 这个
 * 精确值，其余一律按逐次换脑（fail-safe：未知标记不得造出新徽标）。
 */
export function buildDelegateDisplay(activity: DelegateDisplayActivity): DelegateDisplay | undefined {
  if (!isDelegateActivity(activity)) return undefined;
  const rawTitle = activity.toolInput?.title;
  const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : '';
  return {
    title,
    status: activity.status ?? 'pending',
    kind: activity.toolInput?.kind === PRE_DELIVER_CHECK_KIND ? 'pre_deliver_check' : 'delegate',
  };
}
