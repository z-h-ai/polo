/**
 * POO-260 U-C1 — 个人记忆运营开关（`personalMemory`）的宽松解析。
 *
 * 与 `parseCompactionAutomation`（POO-568）/`parseDelegatePolicy`（POO-533）
 * 同构：字段由管理端经 `/api/llm-connections` 下发，是运营数据——解析失败
 * 只能降级为「没有该能力」，绝不能打断连接同步，也不落诊断。运营不配即关：
 * 只有字面量 `true` 才算开，`false` / 缺键 / 类型错 / 任何其他形状一律当
 * 「未配置」＝关（fail closed）。
 *
 * 管理端下发侧是 admin 姊妹卡（POL）的范围；客户端先按缺省关闭实现。
 * 运行时收到 `pm_feature_disabled` 视同未配置：清缓存、隐入口、静默跳过。
 */

/**
 * 宽松解析下发的 `personalMemory` 字段：只有 `=== true` 才算开。永不抛错，
 * 不落诊断。
 */
export function parsePersonalMemory(raw: unknown): boolean {
  return raw === true;
}
