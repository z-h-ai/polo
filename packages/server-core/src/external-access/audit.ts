/**
 * 能力直通（POO-668 C1）— 审计日志（~/.polo-ai/external-access/audit.jsonl）。
 *
 * plan「CLI 安全门机制」审计条：0600、追加、5MiB 轮转留 1 份；两出口
 * （会话工具与 extAccess:invoke）都落。单行结构 = protocol/types.ts 的
 * AuditLine（r1 定案零删除；复审 P2-7 增可选 summaryKey/summaryParams）；
 * summary 由 manifest.summarizeArgs 的结构化结果服务端渲染 ≤200 字——
 * 调用方传入参，本层负责取键渲染并钳长，永不落原始入参与凭据。
 *
 * seq：进程内单调计数，初值从现存文件（含轮转件）的最后一行续接——
 * 重启不回绕。tail(limit ≤200) 供 extAccess:auditTail。
 */

import {
  existsSync,
  mkdirSync,
  appendFileSync,
  readFileSync,
  renameSync,
  statSync,
  chmodSync,
  unlinkSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { CAPABILITY_BY_ID } from '@polo-ai/shared/capabilities'
import { i18n } from '@polo-ai/shared/i18n'
import type { AuditLine, CapabilitySource } from '@polo-ai/shared/protocol'

/** 5MiB 轮转阈值。 */
const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024
/** summary 上限（manifest.summarizeArgs 已钳；本层再兜一道）。 */
const AUDIT_SUMMARY_MAX_CHARS = 200
/** tail 上限（补丁 36：auditTail (limit?) 上限 200）。 */
export const AUDIT_TAIL_MAX = 200

export function getAuditLogPath(configDir: string): string {
  return join(configDir, 'external-access', 'audit.jsonl')
}

/** 截平压空白并钳到 200 字（审计行与确认卡摘要共用口径）。 */
export function clipSummary(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= AUDIT_SUMMARY_MAX_CHARS ? flat : `${flat.slice(0, AUDIT_SUMMARY_MAX_CHARS - 1)}…`
}

/**
 * 结构化摘要 → 服务端回退文案：i18n.t(summaryKey, params) 渲染；i18n
 * 未初始化或缺键（返回 undefined/空串/键本身）时回退键面——与
 * translateRegistryMessage 的「缺表降级键面」同纪律，clipSummary 再钳。
 * 审计行与确认卡摘要共用（capability-registry 也从这里取）。
 */
export function renderCapabilitySummary(structured: { summaryKey: string; params?: Record<string, string | number> }): string {
  const rendered = (i18n.t as unknown as (key: string, params?: Record<string, unknown>) => unknown)(
    structured.summaryKey,
    structured.params ?? {},
  )
  const usable = typeof rendered === 'string' && rendered.length > 0 && rendered !== structured.summaryKey
  return clipSummary(usable ? rendered : structured.summaryKey)
}

/** 从现存文件（当前件 → 轮转件）读最后一条的 seq 续接计数。 */
function readLastSeq(path: string): number {
  for (const candidate of [path, `${path}.1`]) {
    if (!existsSync(candidate)) continue
    try {
      const content = readFileSync(candidate, 'utf8')
      const lines = content.split('\n').filter(line => line.trim().length > 0)
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(lines[i]!) as { seq?: unknown }
          if (typeof parsed.seq === 'number' && Number.isFinite(parsed.seq)) return parsed.seq
        } catch { /* skip torn line */ }
      }
    } catch { /* unreadable file starts seq at 0 */ }
  }
  return 0
}

export interface AuditAppendInput {
  source: CapabilitySource
  capability: string
  /** 原始入参——只用于生成 summary，永不落盘。 */
  args?: unknown
  outcome: AuditLine['outcome']
  pairId?: string
  pairName?: string
  sessionId?: string
  errorCode?: string
  durationMs: number
  /** 宿主时刻（测试可注入）。 */
  now?: Date
}

/**
 * 审计日志：追加型 JSONL。本层不缓冲（审计必须即落盘），不做跨进程锁
 * （单桌面实例纪律同 pairs.json）。
 */
export class AuditLog {
  private readonly path: string
  private seq: number

  constructor(filePath: string) {
    this.path = filePath
    this.seq = readLastSeq(filePath)
  }

  get filePath(): string {
    return this.path
  }

  /**
   * 追加一行审计。返回落盘的完整行（测试断言用）；写盘失败静默吞掉
   * （审计失败不得打断能力调用——门禁链主路径已结算，这里的丢失在
   * warn 可诊断性盘点表里登记为审计层缺陷面）。
   *
   * 复审 P2-7：manifest.summarizeArgs 返回结构化 {summaryKey, params}——
   * 落盘行带可选 summaryKey/summaryParams（渲染端按当前语言出文案），
   * `summary` 字段照旧服务端渲染回退文案（i18n.t，≤200 字钳平），
   * 永不落原始入参与凭据。
   */
  append(input: AuditAppendInput): AuditLine | null {
    const definition = CAPABILITY_BY_ID.get(input.capability)
    const structured = definition ? definition.summarizeArgs(input.args) : null
    const summary = structured
      ? renderCapabilitySummary(structured)
      : String(input.capability)
    this.seq += 1
    const line: AuditLine = {
      v: 1,
      seq: this.seq,
      ts: (input.now ?? new Date()).toISOString(),
      source: input.source,
      ...(input.pairId ? { pairId: input.pairId } : {}),
      ...(input.pairName ? { pairName: input.pairName } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      capability: input.capability,
      risk: definition?.risk ?? 'standard',
      summary,
      ...(structured ? { summaryKey: structured.summaryKey } : {}),
      ...(structured?.params ? { summaryParams: structured.params } : {}),
      outcome: input.outcome,
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      durationMs: input.durationMs,
    }
    try {
      const dir = dirname(this.path)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') chmodSync(dir, 0o700)
      if (existsSync(this.path)) {
        const size = statSync(this.path).size
        if (size + Buffer.byteLength(JSON.stringify(line), 'utf8') + 1 > AUDIT_ROTATE_BYTES) {
          // 轮转：audit.jsonl → audit.jsonl.1（留 1 份，覆盖旧轮转件）。
          try {
            if (existsSync(`${this.path}.1`)) unlinkSync(`${this.path}.1`)
          } catch { /* best-effort */ }
          renameSync(this.path, `${this.path}.1`)
          // 轮转后 seq 续接旧件最大值——保持单调即可，不重置。
        }
      }
      appendFileSync(this.path, `${JSON.stringify(line)}\n`, { encoding: 'utf8' })
      if (process.platform !== 'win32') chmodSync(this.path, 0o600)
      return line
    } catch {
      return null
    }
  }

  /**
   * 读最近 limit 行（≤200）。返回文件顺序（旧→新）的末尾 limit 条，
   * 设置页按时间正序渲染。
   */
  tail(limit?: number): AuditLine[] {
    const capped = Math.max(1, Math.min(limit ?? AUDIT_TAIL_MAX, AUDIT_TAIL_MAX))
    if (!existsSync(this.path)) return []
    try {
      const content = readFileSync(this.path, 'utf8')
      const lines = content.split('\n').filter(l => l.trim().length > 0)
      const slice = lines.slice(-capped)
      const parsed: AuditLine[] = []
      for (const line of slice) {
        try {
          parsed.push(JSON.parse(line) as AuditLine)
        } catch { /* torn line skipped */ }
      }
      return parsed
    } catch {
      return []
    }
  }
}
