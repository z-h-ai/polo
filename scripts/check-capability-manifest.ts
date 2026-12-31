/**
 * POO-667 C0 — capability manifest CI guard（挂 validate:guards）。
 *
 * 规则按卡生效（补丁 29 + 合并后复审 P1-2/P2-5/P2-7/P3）：
 * - C0 生效：清单 schema/id 唯一（import 时 zod 加载校验即红）；high 必带
 *   highRiskClass；带 capabilityId 的 SessionToolDef 与清单双向解析；
 *   SESSION_TOOL_DEFS 每工具要么带 capabilityId 要么列
 *   NON_CAPABILITY_SESSION_TOOLS——后者是 tool-defs.ts 的**冻结字面量**
 *   白名单，本脚本对工具表现场再派生一次并断言与字面量相等（复审 P1-2：
 *   原实现从同一张表派生，规则在生产输入上恒真）；extAccess 通道存在且
 *   LOCAL_ONLY；冻结清单通道存在（RPC_CHANNELS 已分类 ∪ cliManaged.* 族）；
 *   本地常量与 shared 契约逐项相等；apps/cli 通道字面量 ⊆ 冻结清单 ∪
 *   cliManaged.* ∪ 预授权三通道 ∪ {extAccess:invoke, extAccess:revokePair}；
 *   capability.<id>.title/summary（17×2）、capability.<id>.summary.* 结构化
 *   摘要键（复审 P2-7）与 externalAccess.error.*（16）七语齐（有序由
 *   lint:i18n:sorted 另守）。
 * - 随 C2 合入自动启用：「CLI 命令表覆盖恰等于 cli:true」。探针机制：
 *   apps/cli/src/external-access/capability-ids.ts 存在即执行规则，对表取
 *   该文件里的**字面量数组**（复审 P3 规则 9：不经 import——C2 侧可能
 *   re-export manifest 派生集，那会与规则对表同源恒真）；否则打印
 *   SKIP: C2 未合入 并以 0 退出。
 *
 * 规则全部实现为纯函数（runCapabilityManifestChecks），输入可变异——
 * scripts/__tests__/check-capability-manifest.test.ts 用两种变异
 * （未登记的新工具 / 悬空通道）钉 AC-C0-6「缺件即红」。
 *
 * 通道字面量提取规则（补丁 29 + 复审 P2-5）：`.invoke(` 取首参、
 * `.invokeWithTimeout(` 取**第二参**字符串字面量（C2 client.ts 的超时变体
 * 把通道放在第二位）——--validate-server 的步骤名（如 sessions:branch）
 * 不经过这两个调用形，不会误报。
 *
 * 用法：bun run scripts/check-capability-manifest.ts（exit 0 = 过）。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { CAPABILITY_BY_ID, CLI_CAPABILITY_IDS, EXPOSED_CAPABILITIES } from '../packages/shared/src/capabilities/manifest.ts'
import { EXT_ACCESS_ERROR_CODES } from '../packages/shared/src/protocol/external-access-codes.ts'
import { CLI_FROZEN_CHANNELS } from '../packages/shared/src/protocol/cli-frozen-channels.ts'
import { getAllChannelValues } from '../packages/shared/src/protocol/channels.ts'
import { LOCAL_ONLY_CHANNELS, REMOTE_ELIGIBLE_CHANNELS } from '../packages/shared/src/protocol/routing.ts'
import {
  CAPABILITY_TOOL_NAMES,
  NON_CAPABILITY_SESSION_TOOLS,
} from '../packages/session-tools-core/src/index.ts'

// ============================================================
// 纯规则函数（可变异输入；测试从这里钉红）
// ============================================================

export interface ToolDefProbe {
  name: string
  capabilityId?: string
}

export interface ManifestEntryProbe {
  id: string
  status: string
  risk: string
  highRiskClass?: string
  sessionTool: string | null
  cli: boolean
}

export interface ManifestCheckInputs {
  /** SESSION_TOOL_DEFS 投影（name + capabilityId）。 */
  toolDefs: ToolDefProbe[]
  /** 清单投影（id/status/risk/highRiskClass/exits.sessionTool/exits.cli）。 */
  manifest: ManifestEntryProbe[]
  /** NON_CAPABILITY_SESSION_TOOLS——tool-defs.ts 的冻结字面量白名单
   * （复审 P1-2：与派生集的相等在本脚本规则 4 断言）。 */
  nonCapabilitySessionTools: readonly string[]
  /** CAPABILITY_TOOL_NAMES（shared 契约导出）。 */
  capabilityToolNames: readonly string[]
  /** 全部已注册通道（RPC_CHANNELS flatten）。 */
  allChannels: readonly string[]
  localOnlyChannels: ReadonlySet<string>
  remoteEligibleChannels: ReadonlySet<string>
  frozenChannels: readonly string[]
  extAccessErrorCodes: readonly string[]
  /** apps/cli 的 .invoke( 首参字面量（提取规则见文件头）。 */
  cliChannelLiterals: readonly string[]
  /** locale 名 → 扁平键表（七语）。 */
  locales: Record<string, Record<string, string>>
  /** C2 探针：CLI_CAPABILITY_IDS（capability-ids.ts 导出）；null = 未合入。 */
  cliCapabilityIds: ReadonlySet<string> | null
}

export interface ManifestCheckResult {
  ok: boolean
  violations: string[]
  skipped: string[]
}

/** 需要存在且 LOCAL_ONLY 的「清单通道」：extAccess 十通道 + 5 推送 +
 * projectMembers:changed（它们的键面即字面量，由调用方从 RPC_CHANNELS 取）。 */
export const EXT_ACCESS_AND_PM_CHANNELS = [
  'extAccess:pairRequest',
  'extAccess:pairStatus',
  'extAccess:capabilities',
  'extAccess:invoke',
  'extAccess:pairRespond',
  'extAccess:listPairs',
  'extAccess:revokePair',
  'extAccess:setEnabled',
  'extAccess:confirmRespond',
  'extAccess:auditTail',
  'extAccess:pairRequested',
  'extAccess:pairResolved',
  'extAccess:confirmRequested',
  'extAccess:confirmResolved',
  'extAccess:changed',
  'projectMembers:changed',
] as const

/** apps/cli 允许的通道全集（补丁 29 规则行）。 */
export function allowedCliChannels(frozen: readonly string[]): (channel: string) => boolean {
  const frozenSet = new Set(frozen)
  return (channel: string) =>
    frozenSet.has(channel)
    || channel.startsWith('cliManaged.')
    || channel === 'extAccess:pairRequest'
    || channel === 'extAccess:pairStatus'
    || channel === 'extAccess:capabilities'
    || channel === 'extAccess:invoke'
    || channel === 'extAccess:revokePair'
}

export function runCapabilityManifestChecks(inputs: ManifestCheckInputs): ManifestCheckResult {
  const violations: string[] = []
  const skipped: string[] = []

  // ---- 规则 1/2：清单加载校验（zod 在 import 时跑）+ high 必带类 ----
  const ids = new Set<string>()
  for (const entry of inputs.manifest) {
    if (ids.has(entry.id)) violations.push(`清单 id 重复: ${entry.id}`)
    ids.add(entry.id)
    if (entry.risk === 'high' && !entry.highRiskClass) {
      violations.push(`high 能力缺 highRiskClass: ${entry.id}`)
    }
  }

  // ---- 规则 3：带 capabilityId 的 SessionToolDef ↔ 清单双向解析 ----
  const toolToCapability = new Map<string, string>()
  for (const entry of inputs.manifest) {
    if (entry.status === 'exposed' && entry.sessionTool) {
      toolToCapability.set(entry.sessionTool, entry.id)
    }
  }
  for (const def of inputs.toolDefs) {
    if (!def.capabilityId) continue
    const entry = inputs.manifest.find((candidate) => candidate.id === def.capabilityId)
    if (!entry) {
      violations.push(`工具 ${def.name} 的 capabilityId ${def.capabilityId} 不在清单（未登记）`)
      continue
    }
    if (entry.sessionTool !== def.name) {
      violations.push(`工具 ${def.name} ↔ 清单 ${entry.id} 的 sessionTool(${entry.sessionTool}) 不互指`)
    }
  }
  for (const [tool, id] of toolToCapability) {
    const def = inputs.toolDefs.find((candidate) => candidate.name === tool)
    if (!def) {
      violations.push(`清单能力 ${id} 绑定的会话工具 ${tool} 不在 SESSION_TOOL_DEFS`)
    } else if (def.capabilityId !== id) {
      violations.push(`会话工具 ${tool} 的 capabilityId(${def.capabilityId}) 与清单 ${id} 不一致`)
    }
  }
  // 资料库 4 条 sessionTool:null 不得出现在工具表（AC-C0-1 的另一半）。
  for (const entry of inputs.manifest) {
    if (entry.status === 'exposed' && !entry.sessionTool) {
      if (inputs.toolDefs.some((def) => def.name === entry.id)) {
        violations.push(`无会话工具能力 ${entry.id} 意外出现在工具表`)
      }
    }
  }

  // ---- 规则 4：每工具要么带 capabilityId 要么列 NON_CAPABILITY_SESSION_TOOLS ----
  // 输入的 nonCapabilitySessionTools 是 tool-defs.ts 的冻结字面量白名单；
  // 这里对工具表现场再派生一次并与字面量比对（复审 P1-2：原来的列表
  // 从同一张表派生，规则在生产输入上恒真——任何新增无 capabilityId 的
  // 工具都会打破这个相等而红）。
  const nonCapability = new Set(inputs.nonCapabilitySessionTools)
  const derivedNonCapability = inputs.toolDefs
    .filter((def) => !def.capabilityId)
    .map((def) => def.name)
    .sort()
  const literalNonCapability = [...inputs.nonCapabilitySessionTools].sort()
  if (JSON.stringify(derivedNonCapability) !== JSON.stringify(literalNonCapability)) {
    const onlyInLiteral = literalNonCapability.filter((name) => !derivedNonCapability.includes(name))
    const onlyInDerived = derivedNonCapability.filter((name) => !literalNonCapability.includes(name))
    violations.push(
      `NON_CAPABILITY_SESSION_TOOLS 字面量与派生集不一致（工具表新增/移除后未同步冻结白名单）: 仅在字面量=[${onlyInLiteral}] 仅在派生集=[${onlyInDerived}]`,
    )
  }
  for (const def of inputs.toolDefs) {
    if (!def.capabilityId && !nonCapability.has(def.name)) {
      violations.push(`未登记的新工具（无 capabilityId 且不在 NON_CAPABILITY_SESSION_TOOLS）: ${def.name}`)
    }
  }

  // ---- 规则 5：本地常量与 shared 契约逐项相等 ----
  const manifestToolNames = [...toolToCapability.keys()].sort()
  const sharedToolNames = [...inputs.capabilityToolNames].sort()
  if (JSON.stringify(manifestToolNames) !== JSON.stringify(sharedToolNames)) {
    violations.push(
      `CAPABILITY_TOOL_NAMES 与清单 sessionTool 集不一致: shared=[${sharedToolNames}] manifest=[${manifestToolNames}]`,
    )
  }
  // 无工具能力（library 4 条）不得混进 CAPABILITY_TOOL_NAMES。
  for (const name of inputs.capabilityToolNames) {
    if (!toolToCapability.has(name)) {
      violations.push(`CAPABILITY_TOOL_NAMES 含非清单绑定工具: ${name}`)
    }
  }

  // ---- 规则 6：清单与冻结清单通道存在且 LOCAL_ONLY ----
  const channelSet = new Set(inputs.allChannels)
  for (const channel of EXT_ACCESS_AND_PM_CHANNELS) {
    if (!channelSet.has(channel)) {
      violations.push(`清单通道不存在（RPC_CHANNELS 未登记）: ${channel}`)
      continue
    }
    if (!inputs.localOnlyChannels.has(channel)) {
      violations.push(`清单通道必须 LOCAL_ONLY: ${channel}`)
    }
    if (inputs.remoteEligibleChannels.has(channel)) {
      violations.push(`清单通道不得 REMOTE_ELIGIBLE: ${channel}`)
    }
  }
  for (const channel of inputs.frozenChannels) {
    if (channel.startsWith('cliManaged.')) continue
    if (!channelSet.has(channel)) {
      // workspaces:delete 是 CLI 尽力而为清理调用（服务端无 handler，吞
      // CHANNEL_NOT_FOUND）——登记为例外面不登记为红。
      if (channel !== 'workspaces:delete') {
        violations.push(`冻结通道不在 RPC_CHANNELS: ${channel}`)
      }
      continue
    }
    if (!inputs.localOnlyChannels.has(channel) && !inputs.remoteEligibleChannels.has(channel)) {
      violations.push(`冻结通道未分类路由: ${channel}`)
    }
  }

  // ---- 规则 7：apps/cli 通道字面量 ⊆ 冻结清单 ∪ cliManaged.* ∪ 预授权三通道 ∪ {invoke, revokePair} ----
  const allowed = allowedCliChannels(inputs.frozenChannels)
  for (const literal of inputs.cliChannelLiterals) {
    if (!allowed(literal)) {
      violations.push(`apps/cli 通道字面量越界（不在冻结清单/cliManaged.*/extAccess 白名单）: ${literal}`)
    }
  }

  // ---- 规则 8：capability.<id>.title/summary（17×2）+ externalAccess.error.*（16）七语齐 ----
  const exposedIds = inputs.manifest.filter((entry) => entry.status === 'exposed').map((entry) => entry.id)
  const kebab = (code: string) => code.replace(/^EXT_ACCESS_/, '').replace(/_/g, '-').toLowerCase()
  const requiredErrorKeys = inputs.extAccessErrorCodes.map((code) => `externalAccess.error.${kebab(code)}`)
  const expectedErrorKeyCount = 16
  if (requiredErrorKeys.length !== expectedErrorKeyCount) {
    violations.push(`EXT_ACCESS 错误码应为 16 个，实际 ${requiredErrorKeys.length}`)
  }
  const requiredCapabilityKeys = exposedIds.flatMap((id) => [`capability.${id}.title`, `capability.${id}.summary`])
  for (const [locale, messages] of Object.entries(inputs.locales)) {
    for (const key of [...requiredCapabilityKeys, ...requiredErrorKeys]) {
      if (typeof messages[key] !== 'string') {
        violations.push(`${locale}.json 缺键: ${key}`)
      }
    }
  }
  if (Object.keys(inputs.locales).length !== 7) {
    violations.push(`locale 文件应为 7 个，实际 ${Object.keys(inputs.locales).length}`)
  }

  // ---- 规则 8b：capability.<id>.summary.* 结构化摘要键（复审 P2-7）----
  // 每个能力（含占位）至少一个 .summary.<leaf> 叶键，且叶键面在七语间
  // 完全一致——缺键/某语漏键即红（键序由 lint:i18n:sorted 另守）。
  for (const entry of inputs.manifest) {
    const prefix = `capability.${entry.id}.summary.`
    const perLocale = Object.entries(inputs.locales).map(([locale, messages]) => ({
      locale,
      keys: Object.keys(messages)
        .filter((key) => key.startsWith(prefix))
        .sort(),
    }))
    if (perLocale.every(({ keys }) => keys.length === 0)) {
      violations.push(`capability.${entry.id}.summary.* 结构化摘要键缺失（summarizeArgs 契约要求至少一个叶键）`)
      continue
    }
    const referenceKeys = JSON.stringify(perLocale[0]!.keys)
    for (const { locale, keys } of perLocale) {
      if (JSON.stringify(keys) !== referenceKeys) {
        violations.push(`${locale}.json 的 ${prefix}* 叶键面与其他 locale 不一致`)
      }
    }
  }

  // ---- 规则 9（探针）：C2 命令表覆盖恰等于 cli:true ----
  if (inputs.cliCapabilityIds === null) {
    skipped.push('SKIP: C2 未合入（apps/cli/src/external-access/capability-ids.ts 探针不存在）')
  } else {
    const expected = new Set(inputs.manifest.filter((entry) => entry.status === 'exposed' && entry.cli).map((entry) => entry.id))
    for (const id of inputs.cliCapabilityIds) {
      if (!expected.has(id)) violations.push(`CLI 命令表多覆盖（清单 cli:false 或不存在）: ${id}`)
    }
    for (const id of expected) {
      if (!inputs.cliCapabilityIds.has(id)) violations.push(`CLI 命令表缺覆盖（清单 cli:true）: ${id}`)
    }
  }

  return { ok: violations.length === 0, violations, skipped }
}

// ============================================================
// 真实输入采集
// ============================================================

const REPO_ROOT = join(import.meta.dir, '..')

/**
 * 单个源码文本 → 通道字符串字面量（补丁 29 + 复审 P2-5）：
 * - `.invoke(` 取**首参**字符串字面量；
 * - `.invokeWithTimeout(` 取**第二参**字符串字面量（C2 client.ts 的超时
 *   变体把通道放在第二位，首参是超时/选项表达式）。
 * --validate-server 的步骤名（如 sessions:branch）不经过这两个调用形，
 * 不会误报。
 */
export function extractInvokeChannelLiterals(source: string): string[] {
  const literals = new Set<string>()
  const invokeFirstArgPattern = /\.invoke\(\s*(['"])([A-Za-z0-9_.:-]+)\1/g
  const invokeWithTimeoutSecondArgPattern = /\.invokeWithTimeout\(\s*[^,()]*,\s*(['"])([A-Za-z0-9_.:-]+)\1/g
  for (const match of source.matchAll(invokeFirstArgPattern)) {
    literals.add(match[2])
  }
  for (const match of source.matchAll(invokeWithTimeoutSecondArgPattern)) {
    literals.add(match[2])
  }
  return [...literals].sort()
}

/**
 * apps/cli 的 .invoke( 首参 / .invokeWithTimeout( 第二参字面量；跳过测试
 * 与夹具目录。
 *
 * 扫描面 = 交互式 CLI 的生产路径（命令入口与其库模块）——即调用方策略表
 * 守卫的面。两处刻意不扫：
 * - `*.test.ts` / `*.isolated.ts` / `__tests__` / `__fixtures__`：测试与
 *   夹具（server-spawner.isolated.ts 的断言字面量不是调用面）。
 * - `one-shot.ts`：polo run/exec 的一次性 server 路径（不变项 1 零变化；
 *   该 server 只注册会话 handler，session:setModel 等字面量不进策略表
 *   守卫面——收窄它属于 C2 的逐命令 token 规则，不是本守卫的对象）。
 */
export function collectCliChannelLiterals(cliSrcDir: string): string[] {
  const literals = new Set<string>()
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      const stat = statSync(full)
      if (stat.isDirectory()) {
        if (name === '__tests__' || name === '__fixtures__' || name === 'node_modules') continue
        visit(full)
        continue
      }
      if (!name.endsWith('.ts') || name.endsWith('.test.ts') || name.endsWith('.isolated.ts')) continue
      if (name === 'one-shot.ts') continue
      const source = readFileSync(full, 'utf8')
      for (const literal of extractInvokeChannelLiterals(source)) {
        literals.add(literal)
      }
    }
  }
  visit(cliSrcDir)
  return [...literals].sort()
}

function collectLocales(localesDir: string): Record<string, Record<string, string>> {
  const locales: Record<string, Record<string, string>> = {}
  for (const name of ['de', 'en', 'es', 'hu', 'ja', 'pl', 'zh-Hans']) {
    const file = join(localesDir, `${name}.json`)
    if (!existsSync(file)) continue
    locales[name] = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>
  }
  return locales
}

/**
 * C2 探针（补丁 29；复审 P3 规则 9 修正）：capability-ids.ts 存在才启用
 * 「CLI 命令表覆盖恰等于 cli:true」，对表取该文件里的**字面量数组**——
 * 不经 import：C2 侧可能 re-export manifest 派生的 CLI_CAPABILITY_IDS，
 * 那会与规则对表同源、规则恒真。文件须真的落 id 字面量（数组/`as const`
 * 行内均可）；注释里顺带出现裸 id 也会被计入，写这份文件时避免。
 */
/** dotted-id 字面量提取（含三段式如 connector.feishu.connect——POO-667 审查后修正）。 */
export function extractDottedIdLiterals(source: string): ReadonlySet<string> {
  const literals = new Set<string>()
  for (const match of source.matchAll(/['"]([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)+)['"]/g)) {
    literals.add(match[1])
  }
  return literals
}

function probeCliCapabilityIds(): ReadonlySet<string> | null {
  const probePath = join(REPO_ROOT, 'apps', 'cli', 'src', 'external-access', 'capability-ids.ts')
  if (!existsSync(probePath)) return null
  return extractDottedIdLiterals(readFileSync(probePath, 'utf8'))
}

export async function collectManifestCheckInputs(): Promise<ManifestCheckInputs> {
  const { SESSION_TOOL_DEFS } = await import('../packages/session-tools-core/src/index.ts')
  const toolDefs: ToolDefProbe[] = SESSION_TOOL_DEFS.map((def) => ({ name: def.name, capabilityId: def.capabilityId }))
  const manifest: ManifestEntryProbe[] = EXPOSED_CAPABILITIES.concat(
    // 占位行也参与 id 唯一 / high 必带 / i18n 占位键之外的全部规则。
    (await import('../packages/shared/src/capabilities/manifest.ts')).CAPABILITY_MANIFEST.filter(
      (entry) => entry.status !== 'exposed',
    ),
  ).map((entry) => ({
    id: entry.id,
    status: entry.status,
    risk: entry.risk,
    highRiskClass: entry.highRiskClass,
    sessionTool: entry.exits.sessionTool,
    cli: entry.exits.cli,
  }))
  return {
    toolDefs,
    manifest,
    nonCapabilitySessionTools: NON_CAPABILITY_SESSION_TOOLS,
    capabilityToolNames: CAPABILITY_TOOL_NAMES,
    allChannels: getAllChannelValues(),
    localOnlyChannels: LOCAL_ONLY_CHANNELS,
    remoteEligibleChannels: REMOTE_ELIGIBLE_CHANNELS,
    frozenChannels: CLI_FROZEN_CHANNELS,
    extAccessErrorCodes: EXT_ACCESS_ERROR_CODES,
    cliChannelLiterals: collectCliChannelLiterals(join(REPO_ROOT, 'apps', 'cli', 'src')),
    locales: collectLocales(join(REPO_ROOT, 'packages', 'shared', 'src', 'i18n', 'locales')),
    cliCapabilityIds: probeCliCapabilityIds(),
  }
}

export async function main(): Promise<number> {
  const inputs = await collectManifestCheckInputs()
  const result = runCapabilityManifestChecks(inputs)
  for (const line of result.skipped) console.log(line)
  if (result.ok) {
    const c2ProbeActive = inputs.cliCapabilityIds !== null
    console.log(
      `check-capability-manifest: PASS（${inputs.manifest.length} 清单行 / ${inputs.toolDefs.length} 工具 / ${inputs.cliChannelLiterals.length} CLI 字面量 / 7 locale${c2ProbeActive ? ' / C2 命令表规则已启用' : ''}）`,
    )
    return 0
  }
  console.error(`check-capability-manifest: FAIL（${result.violations.length} 项违规）`)
  for (const violation of result.violations) console.error(`  - ${violation}`)
  return 1
}

// bun 直接运行入口（被 import 时不执行）。
if (import.meta.main) {
  process.exitCode = await main()
}

// 引用保持：CAPABILITY_BY_ID / CLI_CAPABILITY_IDS 供 C2 合入后的探针比对扩展使用。
void CAPABILITY_BY_ID
void CLI_CAPABILITY_IDS
