/**
 * POO-568 A0 — 压缩自动化运营开关（信封落盘 + 自动瘦身）的宽松解析。
 *
 * 与 `brainLibrary.deposit`（delegate-policy.ts）同构：字段由管理端经
 * `/api/llm-connections` 下发，是运营数据——解析失败只能降级为「没有该
 * 能力」，绝不能打断连接同步。运营不配即关：只有字面量 `true` 才算开，
 * `false` / 缺键 / 类型错 / 任何其他形状一律当「未配置」= 关。
 *
 * 管理端下发字段本体是另一张卡（polo-admin）；客户端先按缺省关闭实现，
 * 自动化验收走初始化消息注入（Plan 裁决 3）。工程侧总闸在
 * `TURN_RUNTIME_FLAGS.compactionAutomation`（回滚开关，默认开）——两个
 * 闸都开，信封与瘦身才生效。
 */

/**
 * 宽松解析下发的 `compactionAutomation` 字段：只有 `=== true` 才算开。
 * 永不抛错。
 */
export function parseCompactionAutomation(raw: unknown): boolean {
  return raw === true;
}
