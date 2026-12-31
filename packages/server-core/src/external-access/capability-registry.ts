/**
 * 能力直通（POO-668 C1）— 执行器注册表与执行总闸 choke point。
 *
 * 方案结论（plan「方案结论」）：两个出口（会话工具 facade 与
 * extAccess:invoke）都只指向 invokeCapability，不直接执行能力。总闸链：
 * 调用方与空间校验 → 计划模式拒写 → 高危确认 → 执行 → 审计。
 *
 * 执行器分两处注册：
 * - server-core（域 A/B：项目、资料库）→ registerCapabilityExecutor，
 *   由 executors/index.ts 的聚合器（C4 追加两行）在 registerCoreRpcHandlers
 *   里装配；
 * - Electron main（域 C：连接器）→ 同一注册表，由 main/external-access
 *   装配点注册（C5）。
 *
 * 骨架提交（补丁 11）：本文件先落签名与注册表；未注册执行器一律
 * CAPABILITY_UNAVAILABLE（fail closed）。总闸完整链在本卡后续提交落。
 */

import { CAPABILITY_BY_ID } from '@polo-ai/shared/capabilities'
import type { CapabilityExecutor, CapabilityInvokeInput } from './types'
import type { CapabilityInvokeResult } from './types'

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const executors = new Map<string, CapabilityExecutor>()

/**
 * 注册一个能力的执行器。重复注册同 id 直接抛错（装配期冲突=配置错误，
 * 不允许静默覆盖——执行器是唯一可审计入口，换绑必须显式先 unregister）。
 */
export function registerCapabilityExecutor(id: string, executor: CapabilityExecutor): void {
  if (executors.has(id)) {
    throw new Error(`capability executor already registered: ${id}`)
  }
  if (!CAPABILITY_BY_ID.has(id)) {
    // 注册表只收清单内的能力 id——拼错的能力名在装配期就暴露，而不是
    // 第一次调用时才 CAPABILITY_UNKNOWN。
    throw new Error(`capability id not in manifest: ${id}`)
  }
  executors.set(id, executor)
}

/** 测试与卸载用（生产装配不调用）。 */
export function unregisterCapabilityExecutor(id: string): void {
  executors.delete(id)
}

/** 当前已注册的执行器 id（诊断用）。 */
export function registeredCapabilityExecutorIds(): string[] {
  return [...executors.keys()]
}

// ---------------------------------------------------------------------------
// invokeCapability — the ONE choke point
// ---------------------------------------------------------------------------

/**
 * 执行总闸（补丁 06 签名）。骨架版：一律 CAPABILITY_UNAVAILABLE——在总闸
 * 完整链（调用方与空间校验 → 计划模式拒写 → 高危确认 → 执行 → 审计）落
 * 之前，任何能力都不可执行（fail closed；骨架提交先于一切执行器落地，
 * C4/C5 换基到本提交之上只追加注册行）。完整链在本卡后续提交落在同一
 * 函数内——两个出口的调用面不再变。
 */
export async function invokeCapability(input: CapabilityInvokeInput): Promise<CapabilityInvokeResult> {
  const definition = CAPABILITY_BY_ID.get(input.id)
  if (!definition) {
    return { ok: false, error: 'EXT_ACCESS_CAPABILITY_UNKNOWN', message: `未登记的能力：${input.id}` }
  }
  return { ok: false, error: 'EXT_ACCESS_CAPABILITY_UNAVAILABLE', message: `能力 ${input.id} 的执行门未装配` }
}
