/**
 * POO-535 换脑·两通道一致 — 脑子运行收场的状态判定（通道无关）
 *
 * 状态位与错误码词表同 `contract.ts`（DELEGATE_STATUSES /
 * DELEGATE_FAILURE_CODES，与 host-llm-contract 同源）。判定规则与 Pi 通道
 * worker 侧的 delegate-run.ts **逐条一致**（阻塞 5：错误优先；显式超时
 * 标志；文本只是最后的成功证据，绝不能盖过错误）——本模块把那份判定提炼
 * 成纯函数，Claude 通道的嵌套 query 收场走同一份代码，两通道的交回状态
 * 位共用一个词表与一套优先级（UC-04）。
 *
 * Pi 通道的 delegate-run.ts 仍持有自己的一份实现（本卡不动已验收的
 * worker 行为）；收敛到这一份留给后续卡处理。两侧由
 * claude-delegate.test.ts / delegate-run 相关测试分别钉住同形行为。
 */

import type { DelegateFailureCode, DelegateStatus } from './contract.ts';

/**
 * 错误文本 → 机器可读失败码。显式超时标志优先（不用 /abort/i 猜）；
 * 额度耗尽（402 / insufficient credit，FR-10/L4）、安全策略拦截
 * （FR-12）与网关在途上限的 409 in_flight_limit（POO-239；P2-6——交回
 * 可辨识，主人指引「不要立即重派」）单独映射。与 delegate-run.ts 的
 * classifyBrainFailure 同形（低项：402 用词边界精确匹配——`4021ms`
 * 这类子串不得误判）。
 */
export function classifyBrainFailure(
  lastError: string,
  timedOut: boolean,
): 'run_timeout' | 'insufficient_credit' | 'policy_blocked' | 'in_flight_limit' | undefined {
  if (timedOut) return 'run_timeout';
  if (!lastError) return undefined;
  const text = lastError.toLowerCase();
  if (/(^|\D)402($|\D)/.test(text) || text.includes('insufficient_credit') || text.includes('insufficient credit')) return 'insufficient_credit';
  // P2-6：在途上限的确定性 409（POO-239 的 in_flight_limit wire 码）。
  if (/(^|\D)in_flight_limit($|\D)/.test(text) || /in-flight limit/.test(text)) return 'in_flight_limit';
  if (/(^|\D)(policy_blocked|content_filter)($|\D)/.test(text) || text.includes('policy') || text.includes('safety') || text.includes('content filter')) return 'policy_blocked';
  return undefined;
}

/**
 * 脑子自报的结构化状态（阻塞 4：partial 可达——FR-16）。只认 JSON 里
 * 顶层的 status 字段；解析失败按没有自报处理。
 */
export function brainSelfReportedStatus(
  text: string,
): 'completed' | 'partial' | 'no_output' | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { status?: unknown };
    if (parsed.status === 'partial') return 'partial';
    if (parsed.status === 'no_output') return 'no_output';
    if (parsed.status === 'completed') return 'completed';
    return undefined;
  } catch {
    return undefined;
  }
}

/** 判定输入：脑子收场时的三类原始事实。 */
export interface BrainRunOutcomeFacts {
  /** 脑子循环的错误文本（无错误为空）。 */
  lastError: string;
  /** 显式超时标志（POO-553 后通道自身不再有墙钟计时；保留给显式置位方，
   *  如主进程编排层对核对脑子的 deadline 取消路径）。 */
  timedOut: boolean;
  /** 脑子最终文本（结论 + 出处序列化之前的原始产物）。 */
  resultText: string;
}

/** 判定输出：worker 协议 delegate_result 的 result 骨架（不含用量/型号）。 */
export interface BrainRunOutcomeStatus {
  status: DelegateStatus;
  /** 非 completed 时的机器可读原因（completed 不带）。 */
  failure?: { code: DelegateFailureCode; message: string };
}

/**
 * 脑子运行收场的状态判定（与 delegate-run.ts 的判定块逐条同形）：
 * 1. 显式超时标志 → timed_out / run_timeout；
 * 2. 其余错误（含额度/策略映射）→ failed；
 * 3. 自报 partial / no_output → 原样；
 * 4. 有文本 → completed；没文本 → no_output。
 */
export function decideBrainRunOutcomeStatus(
  facts: BrainRunOutcomeFacts,
): BrainRunOutcomeStatus {
  const { lastError, timedOut, resultText } = facts;
  const failureCode = classifyBrainFailure(lastError, timedOut);
  const selfReported = lastError ? undefined : brainSelfReportedStatus(resultText);
  const status: DelegateStatus = failureCode === 'run_timeout'
    ? 'timed_out'
    : failureCode !== undefined
      ? 'failed'
      : lastError
        ? 'failed'
        : selfReported === 'partial' || selfReported === 'no_output'
          ? selfReported
          : resultText.trim()
            ? 'completed'
            : 'no_output';
  if (status === 'completed') return { status };
  return {
    status,
    failure: {
      code: failureCode
        ?? (status === 'no_output' || status === 'partial' ? 'no_progress' : 'model_error'),
      message: lastError
        || (timedOut ? 'delegate exceeded its deadline' : 'delegate produced no usable output'),
    },
  };
}
