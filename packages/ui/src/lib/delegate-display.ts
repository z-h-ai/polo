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

/** 投影输出：只有条目名与状态。 */
export interface DelegateDisplay {
  title: string;
  status: 'running' | 'completed' | 'error' | 'pending' | (string & {});
}

/** 两个通道拼写（Claude 裸名 / Pi 的 mcp__session__ 前缀）。 */
export function isDelegateActivity(activity: DelegateDisplayActivity | undefined | null): boolean {
  const name = activity?.toolName
  return name === 'delegate' || name === 'mcp__session__delegate';
}

/**
 * 构建投影。非 delegate 活动返回 undefined（调用方走原路径）。
 * 徽标文案不在这里（卡 6 的 i18n 键）；时长与 token 不投影（口径是
 * 不显示，没有另造数据源）。
 */
export function buildDelegateDisplay(activity: DelegateDisplayActivity): DelegateDisplay | undefined {
  if (!isDelegateActivity(activity)) return undefined;
  const rawTitle = activity.toolInput?.title;
  const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : '';
  return {
    title,
    status: activity.status ?? 'pending',
  };
}
