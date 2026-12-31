#!/usr/bin/env bun

// POO-589 — GitHub 断链备用发版链（本机）v1：GitHub 构建机器池枯竭或本机连不上
// GitHub 时，用这台 Mac 本机完成构建、校验、组装与发布，绕开 GitHub。
//
// 两种模式（设计已定案，不在本脚本里改）：
//   甲 github-draft   — GitHub 可达：本机/导入产物 → 上传十资产到既有 Draft
//                       （select 报 found 0 才先创建 Draft 再重选）→ 提示用
//                       workflow_dispatch（recover_tag/recover_commit）走
//                       electron-release.yml 既有生产 job 恢复通道。
//   乙 server-direct  — GitHub 完全不可达：本机/导入产物 → 组装发布源 → 经
//                       scripts/updates-server-exec.sh 同通道把十资产以 stdin
//                       流式 tar 直推更新服务器暂存目录，调发布器
//                       publish/verify/confirm 等价命令序列；publish 之后的
//                       步骤失败走 cancel＋rollback-failed 等价补偿。
//
// 版本号仍由发号器（git-flow-release-finish）分配，本链不管发号；publish
// --execute 前置校验 tag 绑定（tag↔commit、双 package.json 版本、发号器
// check、干净工作树、HEAD 在 tag 上）；乙模式 GitHub 不可达时发号核验降级
// 为本地 refs/release/lane 的等价判定，并记「恢复后须补验」欠账。钥匙
// （Developer ID 证书）缺失时：自检红、发布拒绝、构建可跑（mac 构建退回
// smoke 校验模式，见 resolveMacValidationMode）。
//
// 安全边界（硬性）：缺省一切不执行 —— publish 缺省 dry-run 只打印确切命令
// 序列；--execute 先强制内嵌自检＋现场 runValidationCore＋tag 绑定校验，任一
// 不过即拒。本脚本在开发与测试期间绝不允许真的执行任何 publish/上传/SSH 写
// 操作（单测只覆盖纯逻辑与注入 exec 的执行器干跑，零网络零 SSH 零真实 gh）。
//
// 构建镜像 env：<worktree>/.pipeline/local-release-lane.env（.pipeline/ 已被
// .gitignore 覆盖；文件不存在则跳过）在 build/自检时自动加载，供
// ELECTRON_MIRROR / ELECTRON_BUILDER_BINARIES_MIRROR 等使用；shell 已设的
// 同名变量优先。self-check 有 github.com 直连探针，不通=黄并指引写该文件。
//
// 注意：win/linux 产物在本机为交叉构建（electron-dist 平台门需
// POLO_AI_ALLOW_CROSS_PLATFORM_PACKAGING=1 显式放行，用户 2026-12-29 拍板），
// 标「交叉构建、未真机验证」，外部构建的对应产物也可用 import-assets 导入；
// x64 mac 产物为本机交叉构建＋交叉签名，未在 Intel 真机验证（首次演练确认）。
//
// 落盘纪律：全量日志写 .pipeline/local-release-lane/logs/（.pipeline/ 已被
// .gitignore 覆盖），末行回传四字段汇总（scripts/gate-summary.ts 同款格式）。
//
// 子命令：
//   self-check   只读快速自检（分钟级）：逐项绿/黄/红＋修复指引＋总结论。
//   build        mac 双架构本机构建（含 arm64 清单改名与签名审计落位，做法
//                对照 .github/workflows/electron-artifact-full.yml）；win/linux
//                目标在本机经 electron-dist 平台门显式放行交叉构建
//                （POLO_AI_ALLOW_CROSS_PLATFORM_PACKAGING=1，产物标「交叉构建、
//                未真机验证」）。
//   import-assets 把外部构建的 win/linux 产物从指定目录导入 collected/
//                （白名单＋体积>0＋sha256 记 manifest，record 时并入
//                importedAssets）。
//   validate     对暂存产物跑校验：mac 签名审计＋无签名即整体「不可发布」；
//                win/linux 包内容检查并标「未真机验证」。
//   assemble     组装发布源目录（十资产＋schema-3 契约＋合并后的 mac 双架构
//                清单），完全复用 scripts/electron-release-bundle.ts prepare
//                （即 draft-release job 的同一入口）；validateSource 是「复用
//                同一函数」（见 assemble 命令处的差异注释），不触网络。
//   publish      甲/乙两种模式的发布计划；缺省 dry-run，--execute 需自检全绿＋
//                现场校验通过＋tag 绑定校验通过。
//   record       把一次启用的结果写 .pipeline/local-release-lane/<版本>/
//                record.json（含 GitHub 记账欠账 bookkeepingDebt）。

import { cp, mkdir, readFile, readdir, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { formatGateSummary } from './gate-summary'
import { prepareReleaseBundle } from './electron-release-bundle'
import {
  parseReleaseContract,
  RELEASE_CONTRACT_SCHEMA_VERSION,
} from './electron-release-contract'
import { RELEASE_ASSET_NAMES } from './electron-release-draft-identity'
import { isStrictSemver, parseStrictSemverTag } from './strict-semver'
import { evaluateReleaseLane, RELEASE_LANE_REF } from './release-lane-check'
import { validateSource } from './publish-electron-release'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

export const LANE_DIR = '.pipeline/local-release-lane'
export const LANE_LOGS_DIR = `${LANE_DIR}/logs`
export const LANE_ENV_FILE = `${LANE_DIR}.env`
export const MIN_FREE_DISK_BYTES = 40 * 1024 * 1024 * 1024
export const SSH_PROBE_TIMEOUT_MS = 20_000
export const GH_AUTH_TIMEOUT_MS = 10_000
export const GITHUB_REACHABILITY_TIMEOUT_MS = 5_000
/**
 * 发号前终检静态四查上限。余量前提（POO-593 U7 review 建议6）：守卫静态部
 * 分在干净树上秒级，但门禁并行高负载下实测可达 25s——60s 只留出约一倍余
 * 量，是超时保护不是预算；超时＝守卫没跑成（红，evaluateContentGuardRun
 * 会把它与「守卫命中」区分开）。
 */
export const CONTENT_GUARD_TIMEOUT_MS = 60_000
export const GITHUB_REACHABILITY_URL = 'https://github.com'
export const MIRROR_ENV_KEYS = ['ELECTRON_MIRROR', 'ELECTRON_BUILDER_BINARIES_MIRROR'] as const
/**
 * signing 模式 mac 构建必需的三项 env（apps/electron/scripts/
 * validate-final-artifacts.sh:23-25 与 64-74 的 Darwin 分支；CI 从仓库 vars 注
 * 入，本机从 process.env ⊕ lane env 文件合并值取得）。
 */
export const SIGNING_RELEASE_ENV_KEYS = [
  'POLO_AI_RELEASE_MACOS_TEAM_ID',
  'POLO_AI_RELEASE_MACOS_APP_REQUIREMENT',
  'POLO_AI_RELEASE_MACOS_UV_REQUIREMENT',
] as const
/**
 * Bun/uv 运行时下载走 github.com 直连（scripts/build/common.ts
 * downloadBun/downloadUv 的 curl，不走镜像）：lane 调 dist 时显式透传这些
 * 代理 env（复审 Bun/uv 穿透项），保证构建子进程能拿到。
 */
export const PROXY_ENV_KEYS = [
  'https_proxy',
  'HTTPS_PROXY',
  'http_proxy',
  'HTTP_PROXY',
  'no_proxy',
  'NO_PROXY',
] as const
export const UPDATES_VERIFY_URL = 'https://updates.polo.z-h-ai.com/electron/latest'
export const SERVER_RELEASES_DIR = '/data/releases'
export const DISK_HEADROOM_LIMIT_PCT = 70
export const PUBLIC_VERIFY_ATTEMPTS = 6
export const PUBLIC_VERIFY_DELAY_MS = 10_000
export const COMPENSATION_ATTEMPTS = 3
export const COMPENSATION_DELAY_MS = 5_000
/**
 * 补偿动作：前三项与 electron-release.yml 生产 job 的补偿动作
 * （updates-rollback-failed）同序；末尾 compensation-cleanup-staging 是 lane
 * 侧追加——prepare-rollback 已成功后，失败与补偿路径也要清掉远端暂存目录，
 * 不只成功路径。
 */
export const COMPENSATION_STEP_IDS = [
  'compensation-cancel',
  'compensation-rollback-failed',
  'compensation-assert-rollback-target',
  'compensation-cleanup-staging',
] as const
export const CLEANUP_STAGING_STEP_ID = 'cleanup-staging'
export const EXPECTED_PUBLISHER_SCHEMA_LINE = 'POLO_RELEASE_PUBLISHER_SCHEMA=3'
export const EXPECTED_PUBLISHER_ASSETS_LINE = 'POLO_RELEASE_PUBLISHER_ASSETS=10'
/** 与 .github/workflows/electron-artifact-full.yml 的 signing 审计断言逐字对齐。 */
export const REQUIRED_SIGNING_AUDIT_LABELS = [
  '"label":"DMG outer"',
  '"label":"DMG"',
  '"label":"ZIP"',
] as const
export const COMMIT_PATTERN = /^[a-f0-9]{40}$/
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
export const CROSS_PLATFORM_ENV_FLAG = 'POLO_AI_ALLOW_CROSS_PLATFORM_PACKAGING'
export const MAC_X64_CROSS_SIGN_NOTE
  = 'x64 mac 产物为本机交叉构建＋交叉签名，未在 Intel 真机验证（首次演练确认）' as const
export const IMPORTABLE_ASSET_NAMES = [
  'Polo-AI-x64.exe',
  'Polo-AI-x64.AppImage',
  'latest-linux.yml',
] as const
export const BUILD_MANIFEST_SCHEMA = 'polo-local-release-lane-build-manifest/1' as const
export const IMPORTED_ASSETS_MANIFEST_SCHEMA = 'polo-local-release-lane-imported-assets/1' as const
/** assemble 的输入缺一不可（install-app.sh 另取自 scripts/，不在 collected/ 里）。 */
export const BUNDLE_INPUT_NAMES = [
  'Polo-AI-x64.dmg',
  'Polo-AI-x64.zip',
  'Polo-AI-arm64.zip',
  'Polo-AI-arm64.dmg',
  'Polo-AI-x64.AppImage',
  'Polo-AI-x64.exe',
  'latest-mac.yml',
  'latest-mac-arm64.yml',
  'latest-linux.yml',
] as const

export type PublishMode = 'github-draft' | 'server-direct'
export type CheckStatus = 'green' | 'yellow' | 'red'

// ---------------------------------------------------------------------------
// 自检（检查项判定全部是可注入结果的纯函数，IO 只在 CLI 层）
// ---------------------------------------------------------------------------

export interface CheckItem {
  id: string
  label: string
  status: CheckStatus
  detail: string
  remediation?: string
}

export interface SelfCheckSummary {
  items: CheckItem[]
  verdict: 'ready' | 'blocked'
  blockedBy: string[]
}

/** 红即阻塞；黄（公证凭据缺失、github 直连不通）不拦构建、不拦自检结论。 */
export function evaluateSelfCheck(items: CheckItem[]): SelfCheckSummary {
  const blockedBy = items.filter(item => item.status === 'red').map(item => item.id)
  return { items, verdict: blockedBy.length === 0 ? 'ready' : 'blocked', blockedBy }
}

export const SELF_CHECK_IDS = [
  'bun',
  'node-modules',
  'disk',
  'github-reachability',
  'updates-server',
  'mac-signing-identity',
  'signing-release-env',
  'gh-auth',
  'notarization-credentials',
  'content-guard',
] as const

export function evaluateBunAvailability(available: boolean, version: string): CheckItem {
  return {
    id: 'bun',
    label: 'bun 可用',
    status: available ? 'green' : 'red',
    detail: available ? `bun ${version}` : 'bun 不在 PATH 上',
    remediation: available
      ? undefined
      : '安装 bun（见 README.md 安装章节）后重试 self-check',
  }
}

export function evaluateNodeModules(installed: boolean): CheckItem {
  return {
    id: 'node-modules',
    label: '依赖已安装',
    status: installed ? 'green' : 'red',
    detail: installed ? 'node_modules 存在' : '仓库根目录缺 node_modules',
    remediation: installed ? undefined : '运行 bun install --frozen-lockfile',
  }
}

export function evaluateDiskSpace(freeBytes: number): CheckItem {
  const freeGib = freeBytes / (1024 * 1024 * 1024)
  const ok = freeBytes >= MIN_FREE_DISK_BYTES
  return {
    id: 'disk',
    label: '磁盘剩余空间（≥40GB）',
    status: ok ? 'green' : 'red',
    detail: `剩余 ${freeGib.toFixed(1)} GiB`,
    remediation: ok
      ? undefined
      : '四平台产物与中间产物体积很大，清理磁盘至剩余 ≥40GB 后重试',
  }
}

/**
 * github.com 直连可达性＋构建镜像/缓存可达性（本机 2026-12-29 实证
 * SSL_ERROR_SYSCALL：直连不通时构建依赖下载会失败或要走镜像）。
 * 注意（复审非阻塞 6）：Bun/uv 运行时下载走 github.com 直连
 * （scripts/build/common.ts downloadBun/downloadUv 的 curl，common.ts:377/485），
 * 不走镜像；本项不通时这两类下载必须靠代理或预热缓存。
 * 不通=黄：不拦构建，指引镜像 env／代理／预热缓存。
 */
export function evaluateGithubReachability(reachable: boolean, mirrorEnvKeys: string[] = []): CheckItem {
  return {
    id: 'github-reachability',
    label: 'github.com 直连与构建镜像 env（ELECTRON_MIRROR 等）',
    status: reachable ? 'green' : 'yellow',
    detail: reachable
      ? `github.com 直连可达（${GITHUB_REACHABILITY_TIMEOUT_MS / 1000}s 探针）`
      : `github.com 直连不可达（${GITHUB_REACHABILITY_TIMEOUT_MS / 1000}s 超时保护）：ELECTRON_MIRROR 等镜像 env 可救 electron 依赖，但 Bun/uv 运行时下载走 github.com 直连（scripts/build/common.ts，不走镜像）；已加载镜像 env：${mirrorEnvKeys.length > 0 ? mirrorEnvKeys.join(', ') : '无'}`,
    remediation: reachable
      ? undefined
      : `预热 Bun/uv 运行时缓存（用带代理的 shell 跑一次 build）或配代理：把 https_proxy/http_proxy 与 ELECTRON_MIRROR、ELECTRON_BUILDER_BINARIES_MIRROR 等镜像 env 写进 ${LANE_ENV_FILE}（lane build 自动加载，shell 已设的同名变量优先，代理会显式透传给 dist 子进程）后重试`,
  }
}

export interface PublisherCapabilityProbe {
  /** false = 命令没跑起来（环境缺失/超时/网络不通）。 */
  executed: boolean
  exitCode: number
  output: string
  missingSshEnv: boolean
}

/** 期望输出与 workflow 生产 job 的 capability 探针逐字对齐（只读探针）。 */
export function evaluatePublisherCapability(probe: PublisherCapabilityProbe): CheckItem {
  if (probe.missingSshEnv) {
    return {
      id: 'updates-server',
      label: '更新服务器 SSH 通道与发布器能力',
      status: 'red',
      detail: '缺 UPDATES_SSH_HOST 或 UPDATES_SSH_KEY，无法探测发布器',
      remediation: '设置 UPDATES_SSH_HOST/UPDATES_SSH_KEY（同 electron-release.yml 生产 job 的 secrets/vars）后重试',
    }
  }
  if (!probe.executed) {
    return {
      id: 'updates-server',
      label: '更新服务器 SSH 通道与发布器能力',
      status: 'red',
      detail: `探针未完成（exit ${probe.exitCode}，含 ${SSH_PROBE_TIMEOUT_MS / 1000}s 超时保护；网络不通按红项报告不挂死）`,
      remediation: '检查本机到更新服务器的网络与 UPDATES_SSH_* 配置后重试',
    }
  }
  const lines = probe.output.split('\n').map(line => line.trim())
  const hasSchema = lines.includes(EXPECTED_PUBLISHER_SCHEMA_LINE)
  const hasAssets = lines.includes(EXPECTED_PUBLISHER_ASSETS_LINE)
  const ok = probe.exitCode === 0 && hasSchema && hasAssets
  return {
    id: 'updates-server',
    label: '更新服务器 SSH 通道与发布器能力',
    status: ok ? 'green' : 'red',
    detail: ok
      ? `${EXPECTED_PUBLISHER_SCHEMA_LINE} / ${EXPECTED_PUBLISHER_ASSETS_LINE}（只读探针）`
      : `发布器能力不符（exit=${probe.exitCode}，schema=${hasSchema}，assets=${hasAssets}）`,
    remediation: ok
      ? undefined
      : '服务器侧 updates-static 镜像过旧：先部署含 schema-3 十资产发布器的镜像（对照 workflow「Check updates server publisher」步骤）',
  }
}

/** 从 `security find-identity -v -p codesigning` 输出解析 Developer ID Application 身份。 */
export function parseDeveloperIdentities(output: string): string[] {
  return output
    .split('\n')
    .map(line => line.trim().match(/^\d+\)\s+[A-F0-9]{40}\s+"(Developer ID Application: .+)"$/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map(match => match[1]!)
}

/**
 * 本机 electron-builder 实测拒绝带「Developer ID Application: 」前缀的
 * CSC_NAME；lane 组装签名 env 与 self-check 指引都用剥前缀后的写法。
 */
export function normalizeSigningIdentity(name: string): string {
  return name.replace(/^Developer ID Application:\s*/i, '').trim()
}

export function evaluateSigningIdentity(identities: string[]): CheckItem {
  const ok = identities.length > 0
  return {
    id: 'mac-signing-identity',
    label: 'Developer ID Application 签名身份',
    status: ok ? 'green' : 'red',
    detail: ok
      ? `找到 ${identities.length} 个：${identities.join('；')}；构建用 CSC_NAME 写法（已剥前缀）：${normalizeSigningIdentity(identities[0]!)}`
      : '未找到 Developer ID Application 签名身份',
    remediation: ok
      ? undefined
      : '导入 Developer ID Application 证书到钥匙串（缺失时：自检红、发布拒绝、构建可跑）',
  }
}

export const NOTARIZATION_ENV_KEYS = [
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_TEAM_ID',
] as const

/** 公证凭据缺失=黄：不拦构建；真正拦发布的是 mac 签名审计校验。 */
export function evaluateNotarizationCredentials(env: Record<string, string | undefined>): CheckItem {
  const missing = NOTARIZATION_ENV_KEYS.filter(key => !env[key]?.trim())
  const ok = missing.length === 0
  return {
    id: 'notarization-credentials',
    label: 'mac 公证凭据（APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID）',
    status: ok ? 'green' : 'yellow',
    detail: ok
      ? '环境变量齐全'
      : `环境变量缺失：${missing.join(', ')}`,
    remediation: ok
      ? undefined
      : '公证凭据可通过环境变量或钥匙串提供；缺失时 mac 构建退回 smoke 校验（产出未签名产物），发布阶段会因签名审计缺失被判红拒绝',
  }
}

/**
 * signing 三项 env 自检（复审阻塞 2c）：signing 可行（身份＋公证齐）但三项
 * 缺一 → 红（signing 构建会在 validate-final-artifacts.sh 的 Darwin 分支失
 * 败）；signing 不可行（走 smoke）时本项不适用、不红。
 */
export function evaluateSigningReleaseEnv(input: {
  signingFeasible: boolean
  env: Record<string, string | undefined>
}): CheckItem {
  const missing = SIGNING_RELEASE_ENV_KEYS.filter(key => !input.env[key]?.trim())
  const ok = !input.signingFeasible || missing.length === 0
  return {
    id: 'signing-release-env',
    label: `signing 构建三项 env（${SIGNING_RELEASE_ENV_KEYS.join(' / ')}）`,
    status: ok ? 'green' : 'red',
    detail: !input.signingFeasible
      ? '签名身份或公证凭据缺失：mac 构建走 smoke 模式，本项不适用'
      : missing.length === 0
        ? '三项齐全'
        : `signing 可行但三项缺失：${missing.join(', ')}（validate-final-artifacts.sh 的 signing 模式会直接失败）`,
    remediation: ok
      ? undefined
      : `从仓库 vars 取（gh api repos/z-h-ai/polo/actions/variables/<名>）或写进 ${LANE_ENV_FILE}（lane build 自动加载）后重试`,
  }
}

export function evaluateGhAuth(authenticated: boolean, ghMissing: boolean): CheckItem {
  return {
    id: 'gh-auth',
    label: 'gh 认证（模式甲需要）',
    status: authenticated ? 'green' : 'red',
    detail: ghMissing
      ? 'gh CLI 未安装'
      : authenticated ? 'gh 已认证' : 'gh 未认证',
    remediation: authenticated
      ? undefined
      : 'gh 缺失则安装 gh；未认证则 gh auth login。GitHub 完全不可达（走模式乙）时本项预期为红，不影响模式乙',
  }
}

/**
 * 守卫命中 detail 从首条命中行截起 120 字符（POO-593 U7 review 建议5）：守
 * 卫人读输出的前两行是标题（发布终检…）与阶段行（阶段：…），直接从头截
 * 120 只会把头部给操作者看，命中内容全被吞掉。命中行是 renderHuman 的
 * findingLine 形态「检查X …｜位置｜问题｜修法」（前导空白可有）；找不到命中
 * 行（守卫内部错误等异常输出）时退回整段头部截断。
 */
export function guardHitDetail(output: string): string {
  const lines = output.split('\n')
  const firstHit = lines.findIndex((line) => /^\s*检查.+｜/.test(line))
  const from = firstHit === -1 ? output : lines.slice(firstHit).join('\n')
  return from.trim().slice(0, 120)
}

/**
 * 发号前终检（POO-593 U7，定案「备用发版链的 self-check 复用终检」）：备用链
 * 在构建前跑一遍守卫的只读静态四查，红即 blocked（evaluateSelfCheck 现有语
 * 义）。三态：跑了且 exit 0 → 绿；跑了且非 0 → 红（守卫命中，按其输出修）；
 * 没跑成（脚本缺失／spawn 失败／超时）→ 红，指引区分「守卫脚本不可执行」——
 * 没跑成不等于命中，修法完全不同。
 */
export function evaluateContentGuardRun(input: { ran: boolean; exitCode: number | null; error?: string }): CheckItem {
  const label = '发号前终检（release-content-guard 静态四查）'
  if (!input.ran) {
    return {
      id: 'content-guard',
      label,
      status: 'red',
      detail: `守卫没跑成（${input.error ?? 'spawn 失败'}）`,
      remediation: '没跑成≠守卫命中：先排查「守卫脚本不可执行」类原因——确认仓库根有 scripts/release-content-guard.ts、bun 可用（bun --version）、未超时——再重试 self-check',
    }
  }
  const ok = input.exitCode === 0
  return {
    id: 'content-guard',
    label,
    status: ok ? 'green' : 'red',
    detail: ok
      ? '守卫静态四查全绿（exit 0）'
      : `守卫命中（exit ${input.exitCode}）${input.error ? `：${input.error}` : ''}`,
    remediation: ok
      ? undefined
      : '在仓库根手跑 bun scripts/release-content-guard.ts check，按输出修完再自检',
  }
}

/**
 * mac 构建的校验模式选择：签名身份＋公证凭据齐 → signing（workflow 同款，
 * 产出签名审计）；缺任一 → smoke（构建可跑，无审计，发布阶段拒）。
 */
export function resolveMacValidationMode(input: {
  signingIdentityPresent: boolean
  notarizationCredentialsPresent: boolean
}): 'signing' | 'smoke' {
  return input.signingIdentityPresent && input.notarizationCredentialsPresent
    ? 'signing'
    : 'smoke'
}

// ---------------------------------------------------------------------------
// lane env 文件（构建镜像 env；shell 已有的同名变量优先）
// ---------------------------------------------------------------------------

/** 纯函数：解析 KEY=VALUE 行；# 注释与空行跳过；成对引号剥掉；非法键名忽略。 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = line.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) value = value.slice(1, -1)
    out[key] = value
  }
  return out
}

async function loadLaneEnvFile(root: string): Promise<Record<string, string>> {
  const text = await readFile(join(root, LANE_ENV_FILE), 'utf8').catch(() => null)
  return text === null ? {} : parseEnvFile(text)
}

/**
 * 「shell env ⊕ lane env 文件」合并视图：shell 已设的同名变量优先（与
 * laneEnvFill/execCapture 的子进程合并方向一致）。macMode 判定、CSC_NAME、
 * 公证凭据与 signing 三项自检都读这个合并值——写进 env 文件的
 * APPLE_* / POLO_AI_RELEASE_* 必须被判定与自检看到（复审阻塞 2b）。
 */
export function mergeLaneEnv(
  processEnv: Record<string, string | undefined>,
  laneEnv: Record<string, string>,
): Record<string, string> {
  return {
    ...laneEnv,
    ...Object.fromEntries(
      Object.entries(processEnv).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    ),
  }
}

// ---------------------------------------------------------------------------
// shell 引用与端口校验（P2-4：进命令串的外部值一律引号化）
// ---------------------------------------------------------------------------

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** UPDATES_SSH_PORT 缺省 22；必须 1-65535 的正整数，否则报错拒绝。 */
export function parseSshPort(raw: string | undefined): number {
  const value = raw?.trim() ?? ''
  if (value === '') return 22
  if (!/^[1-9][0-9]*$/.test(value) || Number(value) > 65535) {
    throw new Error(`UPDATES_SSH_PORT 必须是 1-65535 的正整数，实际：${value}`)
  }
  return Number(value)
}

// ---------------------------------------------------------------------------
// 发布元数据（进命令串前先钉死形状，防注入）
// ---------------------------------------------------------------------------

export interface ReleaseMetadata {
  version: string
  tag: string
  commit: string
  repository: string
}

export function assertReleaseMetadata(metadata: ReleaseMetadata): void {
  if (!isStrictSemver(metadata.version)) {
    throw new Error(`Version must be strict SemVer: ${metadata.version}`)
  }
  if (metadata.tag !== `v${metadata.version}` || !parseStrictSemverTag(metadata.tag)) {
    throw new Error(`Tag must be exactly v<version>: ${metadata.tag}`)
  }
  if (!COMMIT_PATTERN.test(metadata.commit)) {
    throw new Error('Commit must be a lowercase 40-character SHA')
  }
  if (!REPOSITORY_PATTERN.test(metadata.repository)) {
    throw new Error(`Repository is invalid: ${metadata.repository}`)
  }
}

export function parseRepositoryFromRemote(url: string): string | undefined {
  const trimmed = url.trim().replace(/\.git$/, '')
  const https = trimmed.match(/^https?:\/\/[^/]+\/(.+)$/)
  if (https) return https[1]
  const ssh = trimmed.match(/^[^@]+@([^:/]+):(.+)$/)
  if (ssh) return ssh[2]
  const sshUrl = trimmed.match(/^ssh:\/\/[^/]+\/(.+)$/)
  if (sshUrl) return sshUrl[1]
  return undefined
}

// ---------------------------------------------------------------------------
// 校验（validate）
// ---------------------------------------------------------------------------

export type MagicKind = 'zip' | 'mz' | 'elf' | 'dmg' | 'unknown'

/**
 * 纯函数：按文件头判定包格式（只看前 8 字节）。
 * DMG（electron-builder UDZO）的数据叉以 zlib 流开头：本机产物实测 78 da
 * （2026-12-29 对两份真实 dmg 逐字节核对）。压缩级别不同 FLG 会变（78 01 /
 * 78 9c / …），所以按 RFC 1950 的 (CMF<<8|FLG) % 31 === 0 校验判 zlib 头。
 */
export function detectMagic(bytes: Uint8Array): MagicKind {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)) return 'zip'
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return 'mz'
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return 'elf'
  const cmf = bytes[0]
  const flg = bytes[1]
  if (bytes.length >= 2 && cmf === 0x78 && flg !== undefined && ((cmf << 8) | flg) % 31 === 0) return 'dmg'
  return 'unknown'
}

export interface PackageCheckInput {
  name: string
  target: 'mac' | 'win' | 'linux'
  exists: boolean
  sizeBytes: number
  magic: MagicKind
  /** true=列举成功；false=列举失败；null=无列举工具/不适合列举。 */
  listable: boolean | null
}

export interface PackageCheckResult {
  target: 'mac' | 'win' | 'linux'
  name: string
  status: CheckStatus
  detail: string
}

const EXPECTED_MAGIC_BY_EXTENSION: Record<string, MagicKind> = {
  '.zip': 'zip',
  '.exe': 'mz',
  '.AppImage': 'elf',
  '.dmg': 'dmg',
}

/** win/linux/mac 包内容检查：体积>0、魔数对得上、zip 尽量列举。 */
export function evaluatePackageCheck(input: PackageCheckInput): PackageCheckResult {
  if (!input.exists) {
    return { target: input.target, name: input.name, status: 'red', detail: '产物不存在' }
  }
  if (input.sizeBytes <= 0) {
    return { target: input.target, name: input.name, status: 'red', detail: `体积为 0（${input.sizeBytes} bytes）` }
  }
  const expectedMagic = EXPECTED_MAGIC_BY_EXTENSION[extensionOf(input.name)]
  if (expectedMagic && input.magic !== expectedMagic) {
    return {
      target: input.target,
      name: input.name,
      status: 'red',
      detail: `文件头不是 ${expectedMagic}（实际 ${input.magic}，${input.sizeBytes} bytes）`,
    }
  }
  if (input.listable === false) {
    return { target: input.target, name: input.name, status: 'red', detail: `包内容列举失败（${input.sizeBytes} bytes）` }
  }
  const listNote = input.listable === true ? '可列举' : '未列举（本机无列举工具）'
  return {
    target: input.target,
    name: input.name,
    status: 'green',
    detail: `${input.sizeBytes} bytes，魔数 ${input.magic}，${listNote}；未真机验证`,
  }
}

function extensionOf(name: string): string {
  if (name.endsWith('.AppImage')) return '.AppImage'
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot)
}

export interface SigningAuditInput {
  arch: 'x64' | 'arm64'
  exists: boolean
  nonEmpty: boolean
  labelsFound: string[]
}

/** 与 workflow「Require macOS Developer ID signing audit」同一组断言。 */
export function evaluateSigningAudits(audits: SigningAuditInput[]): {
  status: CheckStatus
  detail: string
  remediation?: string
} {
  const problems: string[] = []
  for (const audit of audits) {
    if (!audit.exists || !audit.nonEmpty) {
      problems.push(`${audit.arch}: 审计文件缺失或为空`)
      continue
    }
    const missing = REQUIRED_SIGNING_AUDIT_LABELS.filter(label => !audit.labelsFound.includes(label))
    if (missing.length > 0) {
      problems.push(`${audit.arch}: 缺审计条目 ${missing.join(', ')}`)
    }
  }
  return {
    status: problems.length === 0 ? 'green' : 'red',
    detail: problems.length === 0
      ? `双架构签名审计完整（${REQUIRED_SIGNING_AUDIT_LABELS.join(' / ')}）`
      : problems.join('；'),
    remediation: problems.length === 0
      ? undefined
      : 'mac 产物必须有 Developer ID 签名＋公证审计才算可发布；无签名身份时自检红、发布拒绝（构建可跑）',
  }
}

export interface ValidationOutcome {
  publishable: boolean
  items: PackageCheckResult[]
  signing: { status: CheckStatus; detail: string; remediation?: string }
}

/** 整体裁决：任一项红即「不可发布」；黄/标注不拦。 */
export function evaluateValidation(input: {
  packages: PackageCheckInput[]
  signingAudits: SigningAuditInput[]
  signingIdentityPresent: boolean
}): ValidationOutcome {
  const items = input.packages.map(evaluatePackageCheck)
  const audits = input.signingIdentityPresent
    ? evaluateSigningAudits(input.signingAudits)
    : {
        status: 'red' as CheckStatus,
        detail: '无 Developer ID 签名身份，mac 判红',
        remediation: evaluateSigningAudits(input.signingAudits).remediation,
      }
  const red = items.some(item => item.status === 'red') || audits.status === 'red'
  return { publishable: !red, items, signing: audits }
}

// ---------------------------------------------------------------------------
// 发布源文件集（对照 RELEASE_ASSET_NAMES 白名单）
// ---------------------------------------------------------------------------

/** 组装产物必须恰好是十资产，多一个少一个都拒。 */
export function assertReleaseSourceFileSet(
  files: string[],
  expected: readonly string[] = RELEASE_ASSET_NAMES,
): void {
  const actual = [...files].sort()
  const wanted = [...expected].sort()
  const missing = wanted.filter(name => !actual.includes(name))
  const unexpected = actual.filter(name => !wanted.includes(name))
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `Release source file set mismatch; missing=[${missing.join(', ')}] unexpected=[${unexpected.join(', ')}]`,
    )
  }
}

/** assemble 前置缺件清单（纯函数）；缺件时错误信息指向 build 或 import-assets。 */
export function missingBundleInputs(present: string[]): string[] {
  return BUNDLE_INPUT_NAMES.filter(name => !present.includes(name))
}

// ---------------------------------------------------------------------------
// 发布计划（纯函数；dry-run 打印与 --execute 执行同一份计划）
// ---------------------------------------------------------------------------

export interface PublishStep {
  id: string
  title: string
  /** 确切命令（shell 形态）；manual 步骤只有提示无命令。 */
  command?: string
  /** 人工步骤：打印但 --execute 不执行（如 workflow_dispatch 恢复通道）。 */
  manual?: boolean
  /** 补偿步骤：仅在 publish 之后的步骤失败后按轮执行（P2-1）。 */
  compensation?: boolean
  /**
   * 该步失败时触发补偿序列（对齐 electron-release.yml:443,470,502）。
   * 不变式（复审阻塞 3）：prepare-rollback 成功后的一切步骤失败都必须补偿，
   * 否则生产机留下 live .rollback-<v>.json，毒化之后正常发版的
   * assert-finalized 并把新版本回滚。cleanup-staging 例外由执行器显式处理：
   * 它在 confirm 之后才跑，失败不转补偿（rollback-failed 会回滚好版本）。
   */
  triggersCompensation?: boolean
  /** 步骤级重试（如 public-verify 6 次×10s，对齐 electron-release.yml:456-467）。 */
  retry?: { attempts: number, delayMs: number }
  /** 执行器在步后解析输出做闸（如 probe-disk-headroom <70%）。 */
  gate?: 'disk-headroom'
  note?: string
}

export interface PublishPlanInput {
  version: string
  tag: string
  commit: string
  repository: string
  sourceDir: string
}

function serverExecCommand(remoteArgs: string): string {
  return `bash scripts/updates-server-exec.sh ${remoteArgs}`
}

/** 模式乙：对照 electron-release.yml 生产 job 的 updates-pull→verify→confirm 序列。 */
export function buildServerDirectPlan(input: PublishPlanInput): PublishStep[] {
  const stagingDir = `${SERVER_RELEASES_DIR}/electron/releases/.incoming-local-${input.version}`
  const publisher = '/usr/local/bin/bun /app/publish-electron-release.ts'
  // P0-1：SSH key 的 authorized_keys 是 forced docker exec（见
  // updates-server-exec.sh 头注），宿主 shell/scp 都不可用、容器里也没有 scp。
  // 上传改走同一 exec 通道：本地 tar 流经该通道 stdin 进容器解包。
  const uploadRemote = `mkdir -p ${stagingDir} && tar -x -C ${stagingDir}`
  const stageUpload = [
    `tar -C ${shellQuote(input.sourceDir)} -cf - .`,
    `UPDATES_SSH_MAX_ATTEMPTS=1 bash scripts/updates-server-exec.sh sh -c ${shellQuote(uploadRemote)}`,
  ].join(' | ')
  // 半截传输防线：远端逐文件 sha256 与本地 shasum 对账（列表一致＋哈希一致）。
  // 两侧 sort 都钉 LC_ALL=C：en_US.UTF-8 等 locale 下 find 输出顺序可能不同
  // （大小写/非 ASCII 文件名），两边顺序不一致会让 diff 恒失败（复审阻塞 4）。
  const verifyRemote = `cd ${stagingDir} && find . -type f | LC_ALL=C sort | xargs sha256sum`
  const stageVerify = [
    `diff <(cd ${shellQuote(input.sourceDir)} && find . -type f | LC_ALL=C sort | xargs shasum -a 256)`,
    `<(bash scripts/updates-server-exec.sh sh -c ${shellQuote(verifyRemote)})`,
  ].join(' ')
  return [
    {
      id: 'probe-capability',
      title: '只读探针：服务器发布器能力（schema=3 / assets=10）',
      command: serverExecCommand(`${publisher} capability`),
    },
    {
      id: 'probe-disk-headroom',
      title: '只读探针：服务器 releases 卷余量（发布器拒绝 ≥70%）',
      command: serverExecCommand(`sh -c 'df -P ${SERVER_RELEASES_DIR} | tail -1'`),
      gate: 'disk-headroom',
      note: '不过闸即在 touching 任何东西之前拒绝（P2-3，对照 electron-release.yml「Check updates server disk headroom」）',
    },
    {
      id: 'prepare-rollback',
      title: '记录回滚前驱（prepare）',
      command: serverExecCommand(`${publisher} prepare --releases-dir ${SERVER_RELEASES_DIR} --version ${input.version}`),
    },
    {
      id: 'stage-upload',
      title: `stdin 流式 tar 上传十资产到 ${stagingDir}（updates-server-exec.sh 同通道）`,
      command: stageUpload,
      triggersCompensation: true,
      note: '同通道即 forced docker exec 的 SSH；中途 SSH 掉线重传会损坏流，故该步禁用通道重试（MAX_ATTEMPTS=1），完整性由 stage-verify 对账兜底',
    },
    {
      id: 'stage-verify',
      title: '上传完整性对账：远端逐文件 sha256 与本地一致（防半截传输）',
      command: stageVerify,
      triggersCompensation: true,
    },
    {
      id: 'publish-source',
      title: '调发布器 publish（validateSource＋容量检查＋切换 electron/latest）',
      command: serverExecCommand(
        `${publisher} publish --source ${stagingDir} --releases-dir ${SERVER_RELEASES_DIR}`
        + ` --version ${input.version} --repository ${input.repository} --tag ${input.tag} --commit ${input.commit}`,
      ),
      triggersCompensation: true,
    },
    {
      id: 'public-verify',
      title: '公开面校验更新源（6 次×10s，对齐 electron-release.yml:456-467）',
      command: `bun scripts/electron-release-bundle.ts verify --url ${UPDATES_VERIFY_URL}`
        + ` --repository ${input.repository} --tag ${input.tag} --version ${input.version} --commit ${input.commit}`,
      retry: { attempts: PUBLIC_VERIFY_ATTEMPTS, delayMs: PUBLIC_VERIFY_DELAY_MS },
      triggersCompensation: true,
    },
    {
      id: 'confirm',
      title: '确认（confirm）',
      command: serverExecCommand(`${publisher} confirm --releases-dir ${SERVER_RELEASES_DIR} --version ${input.version}`),
      triggersCompensation: true,
    },
    {
      id: 'assert-confirmed',
      title: '复核确认指针（assert-confirmed）',
      command: serverExecCommand(`${publisher} assert-confirmed --releases-dir ${SERVER_RELEASES_DIR} --version ${input.version}`),
      triggersCompensation: true,
    },
    {
      id: CLEANUP_STAGING_STEP_ID,
      title: `清理远端暂存目录 ${stagingDir}（confirm 后，P2-2）`,
      command: serverExecCommand(`sh -c ${shellQuote(`rm -rf ${stagingDir}`)}`),
      triggersCompensation: true,
      note: '非致命：失败只告警并留痕，不影响已确认的发布（执行器对 confirm 后的清理失败不转补偿——此刻 latest 已是新版本，rollback-failed 会把好版本回滚）',
    },
    {
      id: 'compensation-cancel',
      title: '补偿：取消服务器侧发布 job（polo-release-job cancel）',
      command: serverExecCommand(`/app/polo-release-job cancel --version ${input.version}`),
      compensation: true,
    },
    {
      id: 'compensation-rollback-failed',
      title: '补偿：回滚失败发布（rollback-failed）',
      command: serverExecCommand(`${publisher} rollback-failed --releases-dir ${SERVER_RELEASES_DIR} --version ${input.version}`),
      compensation: true,
    },
    {
      id: 'compensation-assert-rollback-target',
      title: '补偿：证明精确前驱已恢复 latest（assert-rollback-target）',
      command: serverExecCommand(`${publisher} assert-rollback-target --releases-dir ${SERVER_RELEASES_DIR} --version ${input.version}`),
      compensation: true,
    },
    {
      id: 'compensation-cleanup-staging',
      title: `补偿：清理远端暂存目录 ${stagingDir}（失败与补偿路径也要清，不只成功路径）`,
      command: serverExecCommand(`sh -c ${shellQuote(`rm -rf ${stagingDir}`)}`),
      compensation: true,
      note: 'lane 侧追加（对齐 COMPENSATION_STEP_IDS 注释）：prepare-rollback 已成功后，任何失败路径的补偿都要清掉半截暂存目录',
    },
  ]
}

/** 模式甲：上传十资产到既有 Draft ＋ 身份快照 ＋ 人工恢复通道提示。 */
export function buildGithubDraftPlan(input: PublishPlanInput): PublishStep[] {
  const releasesJson = `${LANE_DIR}/${input.version}/gh/github-releases.json`
  const selectionJson = `${LANE_DIR}/${input.version}/gh/draft-release-selection.json`
  const selectedViewJson = `${LANE_DIR}/${input.version}/gh/draft-release-by-tag.json`
  const releaseJson = `${LANE_DIR}/${input.version}/gh/draft-release.json`
  const identityJson = `${LANE_DIR}/${input.version}/gh/draft-identity.json`
  const selectCommand
    = `bun scripts/electron-release-draft-identity.ts select --github-releases ${releasesJson} --tag ${input.tag} --commit ${input.commit} --output ${selectionJson}`
  // 资产路径引号化：sourceDir 含空格时命令仍成立（复审非阻塞 4）。
  const assets = RELEASE_ASSET_NAMES.map(name => shellQuote(`${input.sourceDir}/${name}`)).join(' ')
  const selectNote = '找不到（found 0）时先执行 create-draft 再重新 select；需要 select 的内置 GraphQL 回退时，导出 GITHUB_REPOSITORY 与 GH_TOKEN 再跑（REST 单查返回单对象不是列表，不可作回退——electron-release-draft-identity asReleaseList 只收数组）'
  // 上传前断言（复审非阻塞 3）：gh release view 与 selection 走同一 tag 解析
  // 面，比对 release id 防止 selection 快照与 tag 实际指向错位后再上传。
  const assertSelectedDraftCommand = [
    `gh release view ${input.tag} --repo ${input.repository} --json id,isDraft,tagName > ${selectedViewJson}`,
    `test "$(jq -r .id ${selectedViewJson})" = "$(jq -r .id ${selectionJson})"`,
    `test "$(jq -r .isDraft ${selectedViewJson})" = "true"`,
    `test "$(jq -r .tagName ${selectedViewJson})" = "${input.tag}"`,
  ].join(' && ')
  return [
    {
      id: 'fetch-releases',
      title: '拉取 Releases 列表（分页）',
      command: `gh api --paginate "repos/${input.repository}/releases?per_page=100" --slurp > ${releasesJson}`,
    },
    {
      id: 'select-draft',
      title: '严格选中该 tag＋commit 的唯一 Draft',
      command: selectCommand,
      note: selectNote,
    },
    {
      id: 'create-draft',
      title: 'Draft 不存在时：创建 Draft Release',
      command: `gh release create ${input.tag} ${assets} --repo ${input.repository} --draft --verify-tag --target ${input.commit} --title ${input.tag} --generate-notes`,
      note: '仅当 select-draft 报 found 0 时执行（P1-1，与 electron-release.yml「Create immutable Draft」的 view/create 分支同语义）',
    },
    {
      id: 'assert-selected-draft',
      title: '上传前断言选中 Draft：按 tag 现查 release 与 selection 的 id 一致且 isDraft=true',
      command: assertSelectedDraftCommand,
      note: 'P2-8 ＋ 复审非阻塞 3：gh release view 与 selection 同一 tag 解析面、比对 id（不是等价绑定）；不一致即中止，不得上传',
    },
    {
      id: 'upload-assets',
      title: '上传十资产到选中的 Draft（同名覆盖，幂等可重跑）',
      command: `gh release upload ${input.tag} ${assets} --repo ${input.repository} --clobber`,
      note: 'gh release upload 只认 tag 定位；目标 release 已由 assert-selected-draft 用「同 tag 现查 release id = 选中 id」锁定',
    },
    {
      id: 'fetch-selected-release',
      title: '按 release id 取选中的 Draft 详情',
      command: `gh api "repos/${input.repository}/releases/$(jq -r .id ${selectionJson})" > ${releaseJson}`,
    },
    {
      id: 'snapshot-identity',
      title: '快照经批准的 Draft 资产身份（对照 draft 身份）',
      command: `bun scripts/electron-release-draft-identity.ts create --release-dir ${shellQuote(input.sourceDir)} --github-release ${releaseJson} --output ${identityJson}`,
    },
    {
      id: 'dispatch-recovery',
      title: '人工：触发 workflow_dispatch 恢复通道走生产 job（有环境审批门）',
      command: `gh workflow run electron-release.yml --repo ${input.repository} -f recover_tag=${input.tag} -f recover_commit=${input.commit}`,
      manual: true,
      note: '生产 job 完成前 GitHub Release 仍是 Draft、更新服务器未切换',
    },
  ]
}

export function buildPublishPlan(mode: PublishMode, input: PublishPlanInput): PublishStep[] {
  return mode === 'github-draft' ? buildGithubDraftPlan(input) : buildServerDirectPlan(input)
}

// ---------------------------------------------------------------------------
// 步骤选择纯函数（P1-1：create-draft 仅在 select 报 found 0 时执行）
// ---------------------------------------------------------------------------

/** select-draft 的 found 0 判定：非零退出且输出以「; found 0」结尾语义。 */
export function isDraftNotFound(result: { exitCode: number, stdout: string, stderr: string }): boolean {
  if (result.exitCode === 0) return false
  return `${result.stdout}\n${result.stderr}`.includes('found 0')
}

/**
 * P1-1：给定 select-draft 的结果，返回其后的执行序（不含已跑完的
 * fetch-releases/首跑 select-draft，不含 manual/补偿）。
 * found=false（found 0）→ 先 create-draft，再重拉列表、重选，然后照常；
 * found=true → 跳过 create-draft 直接断言＋上传。
 */
export function githubDraftStepsAfterSelect(plan: PublishStep[], selectFound: boolean): PublishStep[] {
  const byId = (id: string): PublishStep => {
    const step = plan.find(candidate => candidate.id === id)
    if (!step) throw new Error(`Missing plan step: ${id}`)
    return step
  }
  const tail = ['assert-selected-draft', 'upload-assets', 'fetch-selected-release', 'snapshot-identity'].map(byId)
  if (selectFound) return tail
  return [byId('create-draft'), byId('fetch-releases'), byId('select-draft'), ...tail]
}

// ---------------------------------------------------------------------------
// tag 绑定校验（P1-5：发布必须绑定发号器发出的 tag/commit/version 三连）
// ---------------------------------------------------------------------------

export interface TagBindingEvidence {
  /** git rev-list -n 1 <tag>^{commit}；null = tag 不存在或解析失败。 */
  tagCommit: string | null
  headCommit: string
  /** git show <tag>:package.json 的 version；null = 读不到。 */
  rootVersionAtTag: string | null
  /** git show <tag>:apps/electron/package.json 的 version；null = 读不到。 */
  electronVersionAtTag: string | null
  /**
   * 发号器校验退出码语义（0=通过）：
   * 甲模式 = bun scripts/release-lane-check.ts check 的退出码（走远端
   * git ls-remote）；乙模式 = 本地发号记录 refs/release/lane 的等价判定
   * （复审阻塞 1 方案 A：乙模式 GitHub 不可达，ls-remote 必败）。
   */
  laneCheckExitCode: number
  /** 发号核验未过的精确原因（乙模式本地判定产出；缺省用通用文案）。 */
  issuerDetail?: string
  worktreeClean: boolean
}

function versionFromPackageJson(text: string): string | null {
  try {
    const pkg = JSON.parse(text) as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version : null
  } catch {
    return null
  }
}

export async function collectTagBindingEvidence(
  root: string,
  metadata: ReleaseMetadata,
  exec: LaneExec = execCapture,
  mode: PublishMode = 'github-draft',
): Promise<TagBindingEvidence> {
  const git = async (...args: string[]): Promise<ExecResult> => exec('git', args, { cwd: root })
  const tagCommitResult = await git('rev-list', '-n', '1', `${metadata.tag}^{commit}`)
  const headResult = await git('rev-parse', 'HEAD')
  const rootPkg = await git('show', `${metadata.tag}:package.json`)
  const electronPkg = await git('show', `${metadata.tag}:apps/electron/package.json`)
  const status = await git('status', '--porcelain')
  let laneCheckExitCode: number
  let issuerDetail: string | undefined
  if (mode === 'server-direct') {
    // 复审阻塞 1（方案 A）：乙模式 GitHub 不可达，release-lane-check 的
    // git ls-remote 问远端必败；改读本地发号记录 refs/release/lane（发号器
    // git-flow-release-finish 留在本机的同一 ref），走同一个纯判定
    // evaluateReleaseLane 等价核验「tag 是否当前发号记录的号」。ref 缺失或
    // 不一致都 fail closed，欠账「恢复后须补验」由 buildBookkeepingDebt 记。
    const laneRefResult = await git('rev-parse', RELEASE_LANE_REF)
    const laneSha = laneRefResult.exitCode === 0 ? laneRefResult.stdout.trim().toLowerCase() : ''
    const verdict = evaluateReleaseLane({ laneSha, commit: metadata.commit, tag: metadata.tag })
    laneCheckExitCode = verdict.ok ? 0 : 1
    if (!verdict.ok) issuerDetail = verdict.message
  } else {
    const laneCheck = await exec(
      'bun',
      ['scripts/release-lane-check.ts', 'check', '--tag', metadata.tag, '--commit', metadata.commit],
      // 150s：云门（cloud_gate=enforce）在 check 里逐标记读远端（ls-remote 重试
      // 预算 3×30s 超时＋退避 sleep ≈ 93s，见 release-lane-check.ts），60s 会把
      // 读得到但慢的核对错杀成超时（POO-622 复审 P2）。
      { cwd: root, timeoutMs: 150_000 },
    )
    laneCheckExitCode = laneCheck.exitCode
  }
  return {
    tagCommit: tagCommitResult.exitCode === 0 ? tagCommitResult.stdout.trim().toLowerCase() : null,
    headCommit: headResult.exitCode === 0 ? headResult.stdout.trim().toLowerCase() : '',
    rootVersionAtTag: rootPkg.exitCode === 0 ? versionFromPackageJson(rootPkg.stdout) : null,
    electronVersionAtTag: electronPkg.exitCode === 0 ? versionFromPackageJson(electronPkg.stdout) : null,
    laneCheckExitCode,
    ...(issuerDetail !== undefined ? { issuerDetail } : {}),
    worktreeClean: status.exitCode === 0 && status.stdout.trim() === '',
  }
}

export function evaluateTagBinding(
  evidence: TagBindingEvidence,
  expected: { tag: string, commit: string, version: string },
): PublishGuardVerdict {
  const reasons: string[] = []
  if (!evidence.tagCommit) {
    reasons.push(`tag ${expected.tag} 不存在或无法解析出提交（git rev-list -n 1 ${expected.tag}^{commit} 失败）`)
  } else {
    if (evidence.tagCommit !== expected.commit) {
      reasons.push(`tag ${expected.tag} 指向 ${evidence.tagCommit}，与给定 commit ${expected.commit} 不一致：发布必须绑定发号器发出的那次提交`)
    }
    if (evidence.headCommit !== evidence.tagCommit) {
      reasons.push(`HEAD（${evidence.headCommit}）不在 tag ${expected.tag} 的提交（${evidence.tagCommit}）上：工作树与被发布 tag 不一致`)
    }
  }
  if (evidence.rootVersionAtTag !== expected.version) {
    reasons.push(`tag ${expected.tag} 上根 package.json 版本（${evidence.rootVersionAtTag ?? '读不到'}）≠ ${expected.version}`)
  }
  if (evidence.electronVersionAtTag !== expected.version) {
    reasons.push(`tag ${expected.tag} 上 apps/electron/package.json 版本（${evidence.electronVersionAtTag ?? '读不到'}）≠ ${expected.version}`)
  }
  if (!evidence.worktreeClean) {
    reasons.push('工作树不干净（git status --porcelain 非空）：拒绝发布，先提交或清理')
  }
  if (evidence.laneCheckExitCode !== 0) {
    reasons.push(evidence.issuerDetail
      ?? `发号器校验未通过（bun scripts/release-lane-check.ts check 退出 ${evidence.laneCheckExitCode}）：tag 不是发号器当前在发的号`)
  }
  return { allowed: reasons.length === 0, reasons }
}

// ---------------------------------------------------------------------------
// 守卫（--execute 放行条件）
// ---------------------------------------------------------------------------

const BASE_REQUIRED_CHECK_IDS = ['bun', 'node-modules', 'disk', 'updates-server', 'mac-signing-identity'] as const

/** 模式甲需要 gh；模式乙 GitHub 不可达时不要求 gh。公证凭据是黄项，不放必过清单。 */
export function requiredCheckIdsForMode(mode: PublishMode): string[] {
  return mode === 'github-draft'
    ? [...BASE_REQUIRED_CHECK_IDS, 'gh-auth']
    : [...BASE_REQUIRED_CHECK_IDS]
}

export interface PublishGuardInput {
  mode: PublishMode
  execute: boolean
  checks: CheckItem[]
  sourceReady: boolean
}

export interface PublishGuardVerdict {
  allowed: boolean
  reasons: string[]
}

export function evaluatePublishGuard(input: PublishGuardInput): PublishGuardVerdict {
  if (!input.execute) {
    return {
      allowed: false,
      reasons: ['dry-run：缺省不执行；--execute 且模式所需自检项全绿、发布源过本地校验才放行'],
    }
  }
  const reasons: string[] = []
  const byId = new Map(input.checks.map(item => [item.id, item]))
  for (const id of requiredCheckIdsForMode(input.mode)) {
    const item = byId.get(id)
    if (!item || item.status !== 'green') {
      reasons.push(`自检项 ${id} 不是绿（${item ? item.status : '缺失'}）`)
    }
  }
  if (!input.sourceReady) {
    reasons.push('发布源未通过现场 runValidationCore 校验（复用同一 validateSource；smoke 产物＋补装证书也过不了：审计必须来自本次 signing 构建）')
  }
  return { allowed: reasons.length === 0, reasons }
}

// ---------------------------------------------------------------------------
// record
// ---------------------------------------------------------------------------

export const RECORD_SCHEMA = 'polo-local-release-lane-record/1' as const
export const WIN_LINUX_VERIFICATION_NOTE = '未真机验证：本链只做包内容检查（列举/魔数/体积），未在真实 Windows/Linux 环境安装验证' as const
export const CROSS_BUILD_NOTE_PREFIX = '交叉构建、未真机验证' as const
// POO-597（裁决 2：老款、新款一并标注——备用链两架构都只做签名审计，只标老款会误导
// 读者以为新款做过演练）。
export const MAC_LAUNCH_REHEARSAL_NOTE = '未做启动与升级演练：本链只做签名身份审计（signing 层级，不启动桌面应用、不装上一版）；x64 与 arm64 mac 包均为本机 arm 宿主交叉构建＋交叉签名，主链自 POO-597 起在 Intel 机器做完整演练，与本链不同级' as const

export interface ImportedAsset {
  name: string
  sha256: string
  sizeBytes: number
  /** 导入来源的绝对路径（复审非阻塞 5：import-assets 记来源）。 */
  sourcePath: string
  /** 可得时记录的外部来源 URL（--source-url）。 */
  sourceUrl?: string
  /** 可得时的备注（--note）。 */
  note?: string
}

export interface BuildManifest {
  schema: typeof BUILD_MANIFEST_SCHEMA
  version: string
  tag: string
  commit: string
  builtAt: string
  targets: string[]
  builtTargets: string[]
  crossBuiltTargets: string[]
  macMode: 'signing' | 'smoke'
  notes: string[]
}

export interface ImportedAssetsManifest {
  schema: typeof IMPORTED_ASSETS_MANIFEST_SCHEMA
  version: string
  importedAt: string
  assets: ImportedAsset[]
}

export interface ReleaseRecord {
  schema: typeof RECORD_SCHEMA
  version: string
  tag: string
  commit: string
  repository: string
  mode: PublishMode
  recordedAt: string
  executed: boolean
  checks: Record<string, CheckStatus>
  validation: {
    publishable: boolean
    items: Array<{ target: string, name: string, status: CheckStatus, detail: string }>
    signing: { status: CheckStatus, detail: string }
  }
  winLinuxVerified: false
  winLinuxNote: string
  /** POO-597：备用链 mac 包不做启动与升级演练，两架构同标，如实进记录。 */
  macLaunchUpgradeRehearsed: false
  macLaunchNote: string
  bookkeepingDebt: string[]
  crossBuiltTargets?: string[]
  importedAssets?: ImportedAsset[]
  notes?: string[]
}

/** GitHub 记账欠账：模式乙完全没走 GitHub；模式甲走完生产 job 才算清。 */
export function buildBookkeepingDebt(mode: PublishMode, extra: string[] = []): string[] {
  const base = mode === 'server-direct'
    ? [
        'GitHub Release 尚未创建：事后在 GitHub 补建 Draft 并上传十资产（对照 electron-release-draft-identity.ts 白名单）',
        'GitHub Release 尚未公开发布：补齐资产身份后 PATCH draft=false',
        'publish-electron-release.ts finalize 未跑：须等 GitHub 公开发布完成后补（finalize＋assert-finalized）',
        '远端发号道未能核验（GitHub 不可达），恢复后须补验',
      ]
    : [
        'workflow_dispatch 恢复通道（electron-release.yml）尚未触发：生产 job 完成前 Release 仍是 Draft、更新服务器未切换',
      ]
  return [...base, ...extra]
}

export function buildReleaseRecord(input: {
  metadata: ReleaseMetadata
  mode: PublishMode
  recordedAt: string
  executed: boolean
  checks: CheckItem[]
  validation: ValidationOutcome
  extraDebts?: string[]
  crossBuiltTargets?: string[]
  importedAssets?: ImportedAsset[]
  notes?: string[]
}): ReleaseRecord {
  return {
    schema: RECORD_SCHEMA,
    version: input.metadata.version,
    tag: input.metadata.tag,
    commit: input.metadata.commit,
    repository: input.metadata.repository,
    mode: input.mode,
    recordedAt: input.recordedAt,
    executed: input.executed,
    checks: Object.fromEntries(input.checks.map(item => [item.id, item.status])),
    validation: {
      publishable: input.validation.publishable,
      items: input.validation.items.map(item => ({
        target: item.target,
        name: item.name,
        status: item.status,
        detail: item.detail,
      })),
      signing: { status: input.validation.signing.status, detail: input.validation.signing.detail },
    },
    winLinuxVerified: false,
    winLinuxNote: WIN_LINUX_VERIFICATION_NOTE,
    macLaunchUpgradeRehearsed: false,
    macLaunchNote: MAC_LAUNCH_REHEARSAL_NOTE,
    bookkeepingDebt: buildBookkeepingDebt(input.mode, input.extraDebts),
    ...(input.crossBuiltTargets !== undefined ? { crossBuiltTargets: input.crossBuiltTargets } : {}),
    ...(input.importedAssets !== undefined ? { importedAssets: input.importedAssets } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  }
}

// ---------------------------------------------------------------------------
// IO 层（以下不再是纯函数；单测只测上面的纯逻辑与注入 exec 的执行器）
// ---------------------------------------------------------------------------

export interface ExecResult {
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
}

export type LaneExec = (
  command: string,
  args: string[],
  options?: { cwd?: string, env?: Record<string, string>, timeoutMs?: number },
) => Promise<ExecResult>

async function execCapture(
  command: string,
  args: string[],
  options: { cwd?: string, env?: Record<string, string>, timeoutMs?: number } = {},
): Promise<ExecResult> {
  const env = options.env
    ? Object.fromEntries(
        Object.entries({ ...process.env, ...options.env })
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      )
    : undefined
  const proc = Bun.spawn([command, ...args], {
    cwd: options.cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  })
  let timedOut = false
  const timer = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true
        proc.kill()
      }, options.timeoutMs)
    : undefined
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  const exitCode = await proc.exited
  if (timer) clearTimeout(timer)
  return { exitCode: timedOut ? -1 : exitCode, stdout, stderr, timedOut }
}

async function pathExists(path: string): Promise<boolean> {
  return await stat(path).then(() => true).catch(() => false)
}

async function repoRootDir(): Promise<string> {
  const result = await execCapture('git', ['rev-parse', '--show-toplevel'])
  if (result.exitCode !== 0) throw new Error('Not inside a git repository')
  return result.stdout.trim()
}

async function currentCommit(root: string, exec: LaneExec = execCapture): Promise<string> {
  const result = await exec('git', ['rev-parse', 'HEAD'], { cwd: root })
  if (result.exitCode !== 0) throw new Error(`git rev-parse HEAD failed: ${result.stderr.trim()}`)
  return result.stdout.trim().toLowerCase()
}

/** P2-9：publishedAt 缺省取提交时间（对齐 electron-release.yml 的 %cI）。 */
async function commitTime(root: string, commit: string): Promise<string> {
  const result = await execCapture('git', ['show', '-s', '--format=%cI', commit], { cwd: root })
  if (result.exitCode !== 0) {
    throw new Error(`读不到提交时间（git show -s --format=%cI ${commit}）：${result.stderr.trim()}`)
  }
  return result.stdout.trim()
}

async function repositoryFromGit(root: string, exec: LaneExec = execCapture): Promise<string> {
  const result = await exec('git', ['remote', 'get-url', 'origin'], { cwd: root })
  const parsed = result.exitCode === 0 ? parseRepositoryFromRemote(result.stdout) : undefined
  if (!parsed) throw new Error('Cannot derive repository from git remote origin; pass --repository')
  return parsed
}

async function readElectronVersion(root: string): Promise<string> {
  const pkg = JSON.parse(await readFile(join(root, 'apps', 'electron', 'package.json'), 'utf8')) as { version?: string }
  if (!pkg.version || !isStrictSemver(pkg.version)) {
    throw new Error(`apps/electron/package.json has no strict SemVer version: ${String(pkg.version)}`)
  }
  return pkg.version
}

async function resolveMetadata(
  root: string,
  values: { version?: string, tag?: string, commit?: string, repository?: string },
  exec: LaneExec = execCapture,
): Promise<ReleaseMetadata> {
  const version = values.version ?? await readElectronVersion(root)
  const tag = values.tag ?? `v${version}`
  const commit = (values.commit ?? await currentCommit(root, exec)).toLowerCase()
  const repository = values.repository ?? process.env.GITHUB_REPOSITORY ?? await repositoryFromGit(root, exec)
  const metadata = { version, tag, commit, repository }
  assertReleaseMetadata(metadata)
  return metadata
}

async function laneVersionDir(root: string, version: string): Promise<string> {
  return join(root, LANE_DIR, version)
}

async function appendLog(root: string, slug: string, content: string): Promise<string> {
  const logsDir = join(root, LANE_LOGS_DIR)
  await mkdir(logsDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const path = join(logsDir, `${stamp}-${slug}.log`)
  await writeFile(path, content)
  return path
}

async function readJsonFile<T>(path: string): Promise<T | undefined> {
  return await readFile(path, 'utf8')
    .then(text => JSON.parse(text) as T)
    .catch(() => undefined)
}

function printGateSummary(fields: Parameters<typeof formatGateSummary>[0]): void {
  console.log(formatGateSummary(fields))
}

// ---------------------------------------------------------------------------
// self-check 命令
// ---------------------------------------------------------------------------

async function collectSelfCheckItems(root: string): Promise<CheckItem[]> {
  const items: CheckItem[] = []

  const bunResult = await execCapture('bun', ['--version'])
  items.push(evaluateBunAvailability(bunResult.exitCode === 0, bunResult.stdout.trim()))

  items.push(evaluateNodeModules(await pathExists(join(root, 'node_modules'))))

  const filesystem = await statfs(root)
  items.push(evaluateDiskSpace(Number(filesystem.bfree) * Number(filesystem.bsize)))

  // 环境两坑之一（演练实证）：直连 github.com 会 SSL_ERROR_SYSCALL，构建镜像
  // env 走 lane env 文件；探针不通=黄＋指引。
  const laneEnv = await loadLaneEnvFile(root)
  const mirrorEnvKeys = MIRROR_ENV_KEYS.filter(key => laneEnv[key]?.trim() || process.env[key]?.trim())
  const reachability = await execCapture('curl', [
    '-sS', '-o', '/dev/null', '--max-time', String(GITHUB_REACHABILITY_TIMEOUT_MS / 1000), GITHUB_REACHABILITY_URL,
  ], { timeoutMs: GITHUB_REACHABILITY_TIMEOUT_MS + 2_000 })
  items.push(evaluateGithubReachability(reachability.exitCode === 0, mirrorEnvKeys))

  const missingSshEnv = !process.env.UPDATES_SSH_HOST?.trim() || !process.env.UPDATES_SSH_KEY?.trim()
  const probe: PublisherCapabilityProbe = { executed: false, exitCode: -1, output: '', missingSshEnv }
  if (!missingSshEnv) {
    const script = join(root, 'scripts', 'updates-server-exec.sh')
    const result = await execCapture('bash', [
      script, '/usr/local/bin/bun', '/app/publish-electron-release.ts', 'capability',
    ], {
      cwd: root,
      // 自检探针不重试：updates-server-exec.sh 的重试只该留给真实发布。
      env: { UPDATES_SSH_MAX_ATTEMPTS: '1', UPDATES_SSH_RETRY_BASE_SECONDS: '0' },
      timeoutMs: SSH_PROBE_TIMEOUT_MS,
    })
    probe.executed = !result.timedOut
    probe.exitCode = result.exitCode
    probe.output = `${result.stdout}\n${result.stderr}`
  }
  items.push(evaluatePublisherCapability(probe))

  const identitiesResult = await execCapture('security', ['find-identity', '-v', '-p', 'codesigning'])
  const identities = identitiesResult.exitCode === 0 ? parseDeveloperIdentities(identitiesResult.stdout) : []
  items.push(evaluateSigningIdentity(identities))

  // 复审阻塞 2b：公证凭据与 signing 三项自检读「shell ⊕ lane env 文件」合并
  // 值——写进 env 文件的 APPLE_* / POLO_AI_RELEASE_* 必须被判定与自检看到。
  const mergedEnv = mergeLaneEnv(process.env, laneEnv)
  const notarizationPresent = NOTARIZATION_ENV_KEYS.every(key => mergedEnv[key]?.trim())
  items.push(evaluateSigningReleaseEnv({
    signingFeasible: identities.length > 0 && notarizationPresent,
    env: mergedEnv,
  }))

  const ghMissing = (await execCapture('sh', ['-c', 'command -v gh'])).exitCode !== 0
  const ghAuth = ghMissing
    ? { exitCode: 1 }
    : await execCapture('gh', ['auth', 'status'], { timeoutMs: GH_AUTH_TIMEOUT_MS })
  items.push(evaluateGhAuth(ghAuth.exitCode === 0, ghMissing))

  items.push(evaluateNotarizationCredentials(mergedEnv))

  // 发号前终检（POO-593 U7）：备用链 self-check 复用守卫的只读静态检查
  // （cwd=root）。经 `env -u` 摘掉 GIT_FLOW_RELEASE_BRANCH——守卫按「有该变
  // 量＝合并后」定阶段（空串也算有），ambient 泄漏的变量不得把自检拉进合并
  // 后阶段（渲染层打包、发布说明对账）；self-check 只验静态四查。
  items.push(await collectContentGuardItem(root))
  return items
}

async function collectContentGuardItem(root: string): Promise<CheckItem> {
  const guardScript = join(root, 'scripts', 'release-content-guard.ts')
  if (!(await pathExists(guardScript))) {
    return evaluateContentGuardRun({ ran: false, exitCode: null, error: '找不到 scripts/release-content-guard.ts' })
  }
  try {
    const result = await execCapture('env', [
      '-u', 'GIT_FLOW_RELEASE_BRANCH',
      'bun', guardScript, 'check',
    ], { cwd: root, timeoutMs: CONTENT_GUARD_TIMEOUT_MS })
    if (result.timedOut) {
      return evaluateContentGuardRun({ ran: false, exitCode: null, error: `超时（${CONTENT_GUARD_TIMEOUT_MS / 1000}s 保护）` })
    }
    return evaluateContentGuardRun({
      ran: true,
      exitCode: result.exitCode,
      // 命中 detail 从首条命中行截起（建议5）：直接切头部只给操作者看标题与
      // 阶段行，看不到命中内容。
      error: result.exitCode === 0 ? undefined : guardHitDetail(`${result.stdout}\n${result.stderr}`),
    })
  } catch (err) {
    return evaluateContentGuardRun({ ran: false, exitCode: null, error: String(err instanceof Error ? err.message : err).slice(0, 120) })
  }
}

function printCheckItems(items: CheckItem[]): void {
  for (const item of items) {
    const marker = item.status === 'green' ? '绿' : item.status === 'yellow' ? '黄' : '红'
    console.log(`[${marker}] ${item.label}: ${item.detail}`)
    if (item.remediation) console.log(`       修复指引: ${item.remediation}`)
  }
}

async function runSelfCheck(root: string): Promise<number> {
  const summary = evaluateSelfCheck(await collectSelfCheckItems(root))
  printCheckItems(summary.items)
  console.log(`总结论: ${summary.verdict === 'ready' ? '可进入发版链（黄项不拦构建）' : `被红项阻塞: ${summary.blockedBy.join(', ')}`}`)

  const payload = {
    recordedAt: new Date().toISOString(),
    verdict: summary.verdict,
    blockedBy: summary.blockedBy,
    items: Object.fromEntries(summary.items.map(item => [item.id, item.status])),
  }
  await mkdir(join(root, LANE_DIR), { recursive: true })
  await writeFile(join(root, LANE_DIR, 'self-check-latest.json'), `${JSON.stringify(payload, null, 2)}\n`)

  return summary.verdict === 'ready' ? 0 : 1
}

// ---------------------------------------------------------------------------
// build 命令
// ---------------------------------------------------------------------------

export interface BuildTargetDef {
  id: string
  scriptArgs: string[]
  hostPlatform: 'darwin' | 'win32' | 'linux'
  stage: Array<{ from: string, to?: string }>
  kind: 'mac' | 'win' | 'linux'
}

export const BUILD_TARGETS: Record<string, BuildTargetDef> = {
  'mac-arm64': {
    id: 'mac-arm64',
    scriptArgs: ['run', 'electron:dist:mac', '--arch=arm64'],
    hostPlatform: 'darwin',
    // arm64 构建的 latest-mac.yml 按 workflow 同款改名，让双架构清单在暂存
    // 目录共存，交给 assemble 合并（electron-release-bundle.ts prepare）。
    stage: [
      { from: 'Polo-AI-arm64.dmg' },
      { from: 'Polo-AI-arm64.zip' },
      { from: 'latest-mac.yml', to: 'latest-mac-arm64.yml' },
    ],
    kind: 'mac',
  },
  'mac-x64': {
    id: 'mac-x64',
    scriptArgs: ['run', 'electron:dist:mac', '--arch=x64'],
    hostPlatform: 'darwin',
    stage: [
      { from: 'Polo-AI-x64.dmg' },
      { from: 'Polo-AI-x64.zip' },
      { from: 'latest-mac.yml' },
    ],
    kind: 'mac',
  },
  'win': {
    id: 'win',
    scriptArgs: ['run', 'electron:dist:win', '--arch=x64'],
    hostPlatform: 'win32',
    stage: [{ from: 'Polo-AI-x64.exe' }],
    kind: 'win',
  },
  'linux': {
    id: 'linux',
    scriptArgs: ['run', 'electron:dist:linux', '--arch=x64'],
    hostPlatform: 'linux',
    stage: [
      { from: 'Polo-AI-x64.AppImage' },
      { from: 'latest-linux.yml' },
    ],
    kind: 'linux',
  },
}

export const BUILD_TARGET_ORDER = ['mac-arm64', 'mac-x64', 'win', 'linux'] as const

function macAuditFileName(targetId: string): string {
  return `release-signing-audit-macos-${targetId === 'mac-arm64' ? 'arm64' : 'x64'}.jsonl`
}

export async function runBuild(root: string, argv: string[], exec: LaneExec = execCapture): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      targets: { type: 'string' },
      version: { type: 'string' },
    },
    strict: true,
  })
  if (!values.targets) throw new Error('Usage: build --targets <mac-arm64,mac-x64,win,linux|all> [--version <v>]')
  const requested = values.targets === 'all' ? BUILD_TARGET_ORDER : values.targets.split(',') as Array<keyof typeof BUILD_TARGETS>
  for (const id of requested) {
    if (!BUILD_TARGETS[id]) throw new Error(`Unknown build target: ${id}（可选 ${BUILD_TARGET_ORDER.join(', ')} 或 all）`)
  }

  const metadata = await resolveMetadata(root, values, exec)
  const releaseDir = join(root, 'apps', 'electron', 'release')
  const versionDir = await laneVersionDir(root, metadata.version)
  const collectedDir = join(versionDir, 'collected')
  const auditsDir = join(versionDir, 'audits')
  await mkdir(collectedDir, { recursive: true })
  await mkdir(auditsDir, { recursive: true })

  // 环境两坑之一：自动加载 <worktree>/.pipeline/local-release-lane.env 的构建
  // 镜像 env；shell 已有的同名变量优先（execCapture 里 process.env 先铺底，
  // 这里只填 shell 没设的键）。
  const laneEnv = await loadLaneEnvFile(root)
  const mergedEnv = mergeLaneEnv(process.env, laneEnv)
  const laneEnvFill = Object.fromEntries(
    Object.entries(laneEnv).filter(([key]) => process.env[key] === undefined),
  )
  // Bun/uv 运行时下载走 github.com 直连（scripts/build/common.ts
  // downloadBun/downloadUv 的 curl，不走镜像，复审非阻塞 6）。链上无中间环节
  // 清洗 env（execCapture 与 electron-dist inheritedEnvironment 都全量透传），
  // 实证丢代理发生在 lane 的启动上下文本身——故显式从合并值透传代理 env 给
  // dist 子进程（复审 Bun/uv 穿透项），env 文件里的代理因此成为一等配置。
  const proxyFill = Object.fromEntries(
    PROXY_ENV_KEYS.filter(key => mergedEnv[key]?.trim()).map(key => [key, mergedEnv[key]!]),
  )

  const failures: string[] = []
  const steps = requested.map(id => `dist ${id}`)
  let passed = 0
  let logContent = `local-release-lane build ${metadata.version} (${new Date().toISOString()})\n`
  logContent += 'P2-11：不再显式跑 electron:build——每个 electron:dist:* 内部已跑全链，重复跑会把全链构建做三次\n'

  const signingIdentity = await exec('security', ['find-identity', '-v', '-p', 'codesigning'])
  const identities = signingIdentity.exitCode === 0 ? parseDeveloperIdentities(signingIdentity.stdout) : []
  // 复审阻塞 2b：macMode 判定读合并值——env 文件里的 APPLE_* 必须被看到。
  const macMode = resolveMacValidationMode({
    signingIdentityPresent: identities.length > 0,
    notarizationCredentialsPresent: NOTARIZATION_ENV_KEYS.every(key => mergedEnv[key]?.trim()),
  })
  if (macMode === 'smoke') {
    const note = '无 Developer ID 签名身份或公证凭据：mac 构建退回 smoke 校验模式（构建可跑，产出未签名产物，validate/发布阶段判红拒绝）'
    console.log(`提示: ${note}`)
    logContent += `提示: ${note}\n`
  }

  const builtTargets: string[] = []
  const crossBuiltTargets: string[] = []
  for (const id of requested) {
    const target = BUILD_TARGETS[id]!
    const crossBuild = target.hostPlatform !== process.platform
    const env: Record<string, string> = { ...laneEnvFill, ...proxyFill }
    if (crossBuild) {
      // P1-6(a)：electron-dist 平台门已支持显式放行（5b68641ce，用户拍板）。
      env[CROSS_PLATFORM_ENV_FLAG] = '1'
      crossBuiltTargets.push(id)
      const note = `${id}: 交叉构建（${CROSS_PLATFORM_ENV_FLAG}=1 显式放行）——${CROSS_BUILD_NOTE_PREFIX}，进 record`
      console.log(`提示: ${note}`)
      logContent += `提示: ${note}\n`
    }
    if (target.kind === 'mac') {
      // 与 workflow 同款：per-arch 审计文件路径，避免双架构相互覆盖。
      const auditName = macAuditFileName(id)
      // P1-2(b)：每次 mac dist 前清掉上一次构建留下的签名审计（apps/electron/
      // release 与 lane audits/ 两处），旧审计不得污染新构建判定。
      await rm(join(releaseDir, auditName), { force: true })
      await rm(join(auditsDir, auditName), { force: true })
      env.POLO_AI_RELEASE_SIGNING_AUDIT_FILE = join(releaseDir, auditName)
      env.POLO_AI_ARTIFACT_VALIDATION_MODE = macMode
      // 环境两坑之一：electron-builder 实测拒绝带「Developer ID Application: 」
      // 前缀的 CSC_NAME，组装签名 env 时剥前缀（读合并值，复审阻塞 2b）。
      if (mergedEnv.CSC_NAME?.trim()) env.CSC_NAME = normalizeSigningIdentity(mergedEnv.CSC_NAME)
    }
    const distArgs = target.scriptArgs.slice(1)
    const result = await exec('bun', ['run', ...distArgs], { cwd: root, env })
    logContent += `\n$ bun ${distArgs.join(' ')}\nexit=${result.exitCode}\n${result.stdout}\n${result.stderr}\n`
    if (result.exitCode !== 0) {
      failures.push(`dist ${id} (exit ${result.exitCode})`)
      continue
    }
    let targetFailed = false
    let staged = 0
    for (const entry of target.stage) {
      const source = join(releaseDir, entry.from)
      if (!(await pathExists(source))) {
        failures.push(`${id}: 构建后缺产物 ${entry.from}`)
        targetFailed = true
        continue
      }
      await cp(source, join(collectedDir, entry.to ?? entry.from), { force: true })
      staged += 1
    }
    if (target.kind === 'mac') {
      const auditName = macAuditFileName(id)
      const auditSource = join(releaseDir, auditName)
      if (macMode === 'signing') {
        if (!(await pathExists(auditSource))) {
          failures.push(`${id}: signing 模式构建未产出签名审计 ${auditName}`)
          targetFailed = true
        } else {
          await cp(auditSource, join(auditsDir, auditName), { force: true })
        }
      }
      // smoke 模式不拷审计：audits/ 里没有本次构建的审计，validate/守卫判红。
    }
    if (!targetFailed) {
      passed += 1
      builtTargets.push(id)
      logContent += `[stage] ${id}: ${staged} 个产物 → ${collectedDir}\n`
    }
  }

  // 构建清单：交叉构建标注与 x64 mac 交叉签名标注进 record（P1-6/P2-11）。
  const notes: string[] = []
  if (crossBuiltTargets.length > 0) {
    notes.push(`${CROSS_BUILD_NOTE_PREFIX}：${crossBuiltTargets.join(', ')}`)
  }
  if (builtTargets.includes('mac-x64')) notes.push(MAC_X64_CROSS_SIGN_NOTE)
  const manifest: BuildManifest = {
    schema: BUILD_MANIFEST_SCHEMA,
    version: metadata.version,
    tag: metadata.tag,
    commit: metadata.commit,
    builtAt: new Date().toISOString(),
    targets: [...requested],
    builtTargets,
    crossBuiltTargets,
    macMode,
    notes,
  }
  await writeFile(join(versionDir, 'build-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

  const logPath = await appendLog(root, `build-${metadata.version}`, logContent)
  console.log(`构建步骤: ${steps.join(', ')}`)
  printGateSummary({
    verdict: failures.length === 0 ? 'green' : 'red',
    counts: `${passed}/${steps.length} 通过`,
    countsKey: '步骤',
    failuresKey: '失败',
    failures,
    logPath,
  })
  return failures.length === 0 ? 0 : 1
}

// ---------------------------------------------------------------------------
// validate 命令
// ---------------------------------------------------------------------------

export async function collectPackageInputs(
  collectedDir: string,
  names: Array<{ name: string, target: 'mac' | 'win' | 'linux' }>,
  exec: LaneExec = execCapture,
): Promise<PackageCheckInput[]> {
  const sevenZip = (await exec('sh', ['-c', 'command -v 7z'])).exitCode === 0
  const inputs: PackageCheckInput[] = []
  for (const { name, target } of names) {
    const path = join(collectedDir, name)
    const exists = await pathExists(path)
    if (!exists) {
      inputs.push({ name, target, exists: false, sizeBytes: 0, magic: 'unknown', listable: null })
      continue
    }
    const fileStat = await stat(path)
    if (!fileStat.isFile()) {
      inputs.push({ name, target, exists: false, sizeBytes: 0, magic: 'unknown', listable: null })
      continue
    }
    const bytes = new Uint8Array(await Bun.file(path).slice(0, 8).arrayBuffer())
    const sizeBytes = fileStat.size
    let listable: boolean | null = null
    if (extensionOf(name) === '.zip') {
      const result = await exec('unzip', ['-l', path], { timeoutMs: 60_000 })
      listable = result.exitCode === 0
    } else if (sevenZip) {
      const result = await exec('7z', ['l', path], { timeoutMs: 120_000 })
      listable = result.exitCode === 0
    }
    inputs.push({ name, target, exists: true, sizeBytes, magic: detectMagic(bytes), listable })
  }
  return inputs
}

/**
 * P1-2(c)：签名审计只认本次构建落位的 lane audits/ 目录；apps/electron/release
 * 的回退路径已删——那里可能有旧构建或手工放置的审计，会污染判定。
 */
async function collectSigningAudits(auditsDir: string): Promise<SigningAuditInput[]> {
  const audits: SigningAuditInput[] = []
  for (const arch of ['x64', 'arm64'] as const) {
    const name = `release-signing-audit-macos-${arch}.jsonl`
    const path = join(auditsDir, name)
    const contents = await pathExists(path) ? await readFile(path, 'utf8') : undefined
    const labelsFound = contents
      ? REQUIRED_SIGNING_AUDIT_LABELS.filter(label => contents!.includes(label))
      : []
    audits.push({
      arch,
      exists: contents !== undefined,
      nonEmpty: (contents ?? '').trim() !== '',
      labelsFound,
    })
  }
  return audits
}

async function resolveSigningIdentityPresent(exec: LaneExec = execCapture): Promise<boolean> {
  const result = await exec('security', ['find-identity', '-v', '-p', 'codesigning'])
  return result.exitCode === 0 && parseDeveloperIdentities(result.stdout).length > 0
}

/** validate/record/publish 共用的核心校验（IO 采集 → evaluateValidation 纯判定）。 */
export async function runValidationCore(
  root: string,
  metadata: ReleaseMetadata,
  collectedDir: string,
  exec: LaneExec = execCapture,
): Promise<ValidationOutcome> {
  const packageNames: Array<{ name: string, target: 'mac' | 'win' | 'linux' }> = [
    { name: 'Polo-AI-x64.zip', target: 'mac' },
    { name: 'Polo-AI-arm64.zip', target: 'mac' },
    { name: 'Polo-AI-x64.dmg', target: 'mac' },
    { name: 'Polo-AI-arm64.dmg', target: 'mac' },
    { name: 'Polo-AI-x64.exe', target: 'win' },
    { name: 'Polo-AI-x64.AppImage', target: 'linux' },
  ]
  const packages = await collectPackageInputs(collectedDir, packageNames, exec)
  const versionDir = await laneVersionDir(root, metadata.version)
  const signingAudits = await collectSigningAudits(join(versionDir, 'audits'))
  return evaluateValidation({
    packages,
    signingAudits,
    signingIdentityPresent: await resolveSigningIdentityPresent(exec),
  })
}

async function runValidate(root: string, argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      version: { type: 'string' },
    },
    strict: true,
  })
  const metadata = await resolveMetadata(root, values)
  const collectedDir = values.dir ?? join(await laneVersionDir(root, metadata.version), 'collected')
  const outcome = await runValidationCore(root, metadata, collectedDir)

  for (const item of outcome.items) {
    const marker = item.status === 'green' ? '绿' : item.status === 'yellow' ? '黄' : '红'
    console.log(`[${marker}] ${item.target}/${item.name}: ${item.detail}`)
  }
  const marker = outcome.signing.status === 'green' ? '绿' : '红'
  console.log(`[${marker}] mac 签名审计: ${outcome.signing.detail}`)
  if (outcome.signing.remediation) console.log(`       修复指引: ${outcome.signing.remediation}`)
  console.log(`整体: ${outcome.publishable ? '可发布（win/linux 未真机验证标注进 record）' : '不可发布'}`)

  const failures = [
    ...outcome.items.filter(item => item.status === 'red').map(item => `${item.target}/${item.name}`),
    ...(outcome.signing.status === 'red' ? ['mac 签名审计'] : []),
  ]
  const logPath = await appendLog(root, `validate-${metadata.version}`, JSON.stringify({ metadata, outcome }, null, 2))
  printGateSummary({
    verdict: outcome.publishable ? 'green' : 'red',
    counts: `${outcome.items.length + 1} 项中 ${outcome.items.length + 1 - failures.length} 通过`,
    countsKey: '检查',
    failuresKey: '失败',
    failures,
    logPath,
  })
  return outcome.publishable ? 0 : 1
}

// ---------------------------------------------------------------------------
// assemble 命令（复用 electron-release-bundle.ts prepare = draft-release job 同一入口）
//
// P2-9 措辞与差异标注：这里的校验是「复用同一函数」——prepareReleaseBundle
// 内部与 publish 命令用的都是 scripts/publish-electron-release.ts 导出的同一
// validateSource，不是另写一份本地复刻。与服务器 publish 的差异：降级拒绝、
// 容量闸（MAX_DISK_USAGE）、发布锁、补偿标记都由服务器侧 publish 步骤执行，
// 本地只做同一函数的内容校验。
// ---------------------------------------------------------------------------

async function runAssemble(root: string, argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: 'string' },
      source: { type: 'string' },
      'install-script': { type: 'string' },
      repository: { type: 'string' },
      tag: { type: 'string' },
      commit: { type: 'string' },
      version: { type: 'string' },
      'published-at': { type: 'string' },
    },
    strict: true,
  })
  if (!values.out) throw new Error('Usage: assemble --out <dir> [--source <collected-dir>] [--repository ...] [--tag ...] [--commit ...]')
  const metadata = await resolveMetadata(root, values)
  const sourceDir = values.source ?? join(await laneVersionDir(root, metadata.version), 'collected')
  const installScript = values['install-script'] ?? join(root, 'scripts', 'install-app.sh')

  // 缺件前置检查：错误信息直接指向 build 或 import-assets（P1-6）。
  const present = await readdir(sourceDir).catch(() => [] as string[])
  const missing = missingBundleInputs(present)
  if (missing.length > 0) {
    throw new Error(
      `发布源缺件（${missing.join(', ')}）：先用 build --targets <...> 构建齐，`
      + `或用 import-assets --from <外部构建目录> 导入外部构建的 win/linux 产物，再跑 assemble`,
    )
  }

  const contract = await prepareReleaseBundle({
    inputDir: sourceDir,
    outputDir: resolve(values.out),
    installScript,
    repository: metadata.repository,
    tag: metadata.tag,
    version: metadata.version,
    commitSha: metadata.commit,
    // P2-9：publishedAt 缺省取提交时间（对齐 electron-release.yml 的 %cI）。
    publishedAt: values['published-at'] ?? await commitTime(root, metadata.commit),
  })
  // 组装完做文件集完整性检查：恰好十资产（prepareReleaseBundle 内部已跑
  // 复用的同一 validateSource：sha 对齐、只许常规文件、契约可解析；这里再
  // 对照白名单）。
  const files = (await readdir(resolve(values.out))).sort()
  assertReleaseSourceFileSet(files)
  if (contract.schemaVersion !== RELEASE_CONTRACT_SCHEMA_VERSION) {
    throw new Error(`Assembled contract unexpectedly uses schema ${contract.schemaVersion}`)
  }
  console.log(`发布源已组装: ${resolve(values.out)}`)
  console.log(`十资产齐全; 契约 schema=${contract.schemaVersion}, tag=${contract.tag}, commit=${contract.commitSha.slice(0, 12)}`)
  return 0
}

// ---------------------------------------------------------------------------
// import-assets 命令（P1-6(b)：导入外部构建的 win/linux 产物）
// ---------------------------------------------------------------------------

export function evaluateImportCandidates(
  entries: Array<{ name: string, sizeBytes: number }>,
): { accepted: Array<{ name: string, sizeBytes: number }>, problems: string[] } {
  const accepted: Array<{ name: string, sizeBytes: number }> = []
  const problems: string[] = []
  for (const entry of entries) {
    if (!(IMPORTABLE_ASSET_NAMES as readonly string[]).includes(entry.name)) {
      problems.push(`${entry.name}: 不在可导入白名单（${IMPORTABLE_ASSET_NAMES.join(', ')}）`)
      continue
    }
    if (entry.sizeBytes <= 0) {
      problems.push(`${entry.name}: 体积为 0（${entry.sizeBytes} bytes）`)
      continue
    }
    accepted.push(entry)
  }
  return { accepted, problems }
}

async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256')
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk)
  return hasher.digest('hex')
}

export async function runImportAssets(root: string, argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      from: { type: 'string' },
      version: { type: 'string' },
      tag: { type: 'string' },
      commit: { type: 'string' },
      repository: { type: 'string' },
      'source-url': { type: 'string' },
      note: { type: 'string' },
    },
    strict: true,
  })
  if (!values.from) throw new Error('Usage: import-assets --from <外部构建目录> [--version <v>]')
  const metadata = await resolveMetadata(root, values)
  const fromDir = resolve(values.from)
  if (!(await pathExists(fromDir))) throw new Error(`导入目录不存在：${fromDir}`)
  const versionDir = await laneVersionDir(root, metadata.version)
  const collectedDir = join(versionDir, 'collected')
  await mkdir(collectedDir, { recursive: true })

  const entries = (await readdir(fromDir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && !entry.name.startsWith('.'))
  const candidates: Array<{ name: string, sizeBytes: number }> = []
  for (const entry of entries) {
    candidates.push({ name: entry.name, sizeBytes: (await stat(join(fromDir, entry.name))).size })
  }
  const { accepted, problems } = evaluateImportCandidates(candidates)
  if (problems.length > 0) throw new Error(`导入被拒：\n- ${problems.join('\n- ')}`)
  if (accepted.length === 0) {
    throw new Error(`导入目录没有可导入的 win/linux 产物（白名单：${IMPORTABLE_ASSET_NAMES.join(', ')}）`)
  }

  const manifestPath = join(versionDir, 'imported-assets.json')
  const existing = await readJsonFile<ImportedAssetsManifest>(manifestPath)
  const assetsByName = new Map<string, ImportedAsset>((existing?.assets ?? []).map(asset => [asset.name, asset]))
  const sourceUrl = values['source-url']?.trim()
  const note = values.note?.trim()
  for (const item of accepted) {
    const source = join(fromDir, item.name)
    const sha256 = await sha256File(source)
    await cp(source, join(collectedDir, item.name), { force: true })
    // 复审非阻塞 5：来源进 manifest（sourcePath 必有；sourceUrl/note 可得时记）。
    assetsByName.set(item.name, {
      name: item.name,
      sha256,
      sizeBytes: item.sizeBytes,
      sourcePath: source,
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(note ? { note } : {}),
    })
    console.log(`已导入 ${item.name}（${item.sizeBytes} bytes，sha256 ${sha256.slice(0, 12)}…）→ ${collectedDir}`)
  }
  const manifest: ImportedAssetsManifest = {
    schema: IMPORTED_ASSETS_MANIFEST_SCHEMA,
    version: metadata.version,
    importedAt: new Date().toISOString(),
    assets: [...assetsByName.values()].sort((a, b) => a.name.localeCompare(b.name)),
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`manifest 已更新: ${manifestPath}（${manifest.assets.length} 项；record 时并入 importedAssets）`)
  return 0
}

// ---------------------------------------------------------------------------
// publish 命令（缺省 dry-run；--execute 绑定自检＋现场校验＋tag 绑定守卫）
// ---------------------------------------------------------------------------

async function runPublish(root: string, argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: 'string' },
      execute: { type: 'boolean' },
      source: { type: 'string' },
      repository: { type: 'string' },
      tag: { type: 'string' },
      commit: { type: 'string' },
      version: { type: 'string' },
    },
    strict: true,
  })
  if (values.mode !== 'github-draft' && values.mode !== 'server-direct') {
    throw new Error('Usage: publish --mode <github-draft|server-direct> [--execute] [--source <dir>]')
  }
  const mode: PublishMode = values.mode
  const metadata = await resolveMetadata(root, values)
  const sourceDir = resolve(values.source ?? join(await laneVersionDir(root, metadata.version), 'release'))
  if (!(await pathExists(sourceDir))) {
    throw new Error(`发布源不存在：${sourceDir}（先跑 assemble --out ${sourceDir}）`)
  }
  const executing = values.execute === true

  if (executing) {
    // P1-5：发布绑定发号器 tag——tag↔commit、双 package.json 版本、发号器
    // check、干净工作树、HEAD 在 tag 上；任一不过即拒绝 execute。乙模式
    // GitHub 不可达：发号核验降级为本地 refs/release/lane 等价判定（复审
    // 阻塞 1 方案 A），补验欠账记进 record。
    console.log('发号器与 tag 绑定校验（P1-5）…')
    const binding = evaluateTagBinding(await collectTagBindingEvidence(root, metadata, execCapture, mode), metadata)
    if (!binding.allowed) {
      for (const reason of binding.reasons) console.error(`  ✗ ${reason}`)
      console.error('拒绝 execute：发布必须绑定发号器发出的 tag/commit/version 三连')
      return 1
    }
    console.log(mode === 'server-direct'
      ? '  ✓ tag/commit/version 绑定通过；发号核验走本地发号记录 refs/release/lane（远端补验欠账记 record）'
      : '  ✓ tag/commit/version 绑定与发号器校验通过，工作树干净')
  }
  if (mode === 'server-direct') {
    // P2-4：端口必须正整数，否则在触碰任何东西之前报错。
    parseSshPort(process.env.UPDATES_SSH_PORT)
  }

  // 前置：发布源跑「复用同一函数」的 validateSource（不触网；与服务器 publish
  // 的差异见 assemble 命令处的注释）。
  await validateSource(sourceDir, {
    repository: metadata.repository,
    tag: metadata.tag,
    version: metadata.version,
    commitSha: metadata.commit,
  })

  const plan = buildPublishPlan(mode, { ...metadata, sourceDir })

  let checks: CheckItem[]
  let sourceReady = true
  if (executing) {
    // --execute 强制内嵌自检：现场重跑全部检查项（顺带刷新快照），不全绿即拒。
    console.log('内嵌自检（--execute 强制现场重跑）…')
    checks = await collectSelfCheckItems(root)
    printCheckItems(checks)
    await mkdir(join(root, LANE_DIR), { recursive: true })
    const summary = evaluateSelfCheck(checks)
    await writeFile(join(root, LANE_DIR, 'self-check-latest.json'), `${JSON.stringify({
      recordedAt: new Date().toISOString(),
      verdict: summary.verdict,
      blockedBy: summary.blockedBy,
      items: Object.fromEntries(checks.map(item => [item.id, item.status])),
    }, null, 2)}\n`)

    // P1-2(a)：放行条件绑定现场 runValidationCore 的 publishable，不再硬编码。
    console.log('现场校验发布源（--execute 绑定 runValidationCore 判定）…')
    const validation = await runValidationCore(root, metadata, sourceDir)
    for (const item of validation.items) {
      const marker = item.status === 'green' ? '绿' : item.status === 'yellow' ? '黄' : '红'
      console.log(`[${marker}] ${item.target}/${item.name}: ${item.detail}`)
    }
    const signingMarker = validation.signing.status === 'green' ? '绿' : '红'
    console.log(`[${signingMarker}] mac 签名审计: ${validation.signing.detail}`)
    sourceReady = validation.publishable
    console.log(`现场校验结论: ${sourceReady ? '可发布' : '不可发布（拒绝执行）'}`)
  } else {
    const selfCheckRaw = await readJsonFile<{ items?: Record<string, CheckStatus> }>(join(root, LANE_DIR, 'self-check-latest.json'))
    checks = Object.entries(selfCheckRaw?.items ?? {}).map(([id, status]) => ({
      id,
      label: id,
      status: status ?? 'yellow',
      detail: '来自 self-check-latest.json 快照（dry-run 展示用；--execute 会现场重跑）',
    }))
  }
  const guard = evaluatePublishGuard({ mode, execute: executing, checks, sourceReady })

  console.log(`publish 模式: ${mode}${executing ? '（--execute）' : '（dry-run 缺省，不执行）'}`)
  console.log(`发布源: ${sourceDir}（已通过复用的同一 validateSource）`)
  console.log(`前置条件: 内嵌自检必过项 = ${requiredCheckIdsForMode(mode).join(', ')}；发布源过本地校验；${executing ? 'tag 绑定校验通过' : 'tag 绑定校验在 --execute 时强制'}`)
  for (const step of plan) {
    const tag = step.manual ? '[人工]' : step.compensation ? '[补偿]' : '[执行]'
    console.log(`\n${tag} ${step.id}: ${step.title}`)
    if (step.command) console.log(`  $ ${step.command}`)
    if (step.note) console.log(`  # ${step.note}`)
  }

  if (!guard.allowed) {
    console.log(`\n不放行执行: ${guard.reasons.join('；')}`)
    return executing ? 1 : 0
  }
  await executePublishPlan(root, metadata, mode, plan)
  return 0
}

// ---------------------------------------------------------------------------
// --execute 的执行器（注入 deps 才可在单测中干跑；开发/测试期间禁止真执行）
// ---------------------------------------------------------------------------

export interface PublishExecutorDeps {
  exec: LaneExec
  sleep: (ms: number) => Promise<void>
  appendLog: (root: string, slug: string, content: string) => Promise<string>
}

const defaultExecutorDeps: PublishExecutorDeps = {
  exec: execCapture,
  sleep: ms => Bun.sleep(ms),
  appendLog,
}

const STEP_TIMEOUT_MS = 30 * 60_000
const COMPENSATION_STEP_TIMEOUT_MS = 10 * 60_000

/**
 * 补偿（P2-1/P1-3）：对齐 .github/actions/updates-rollback-failed——
 * cancel → rollback-failed → assert-rollback-target 整序重试
 * COMPENSATION_ATTEMPTS 轮，轮间隔 COMPENSATION_DELAY_MS；每一轮每一步的
 * 命令/退出码/输出都追加进 log 缓冲，finally 统一落盘。
 */
async function runCompensation(
  root: string,
  plan: PublishStep[],
  log: { text: string },
  deps: PublishExecutorDeps,
): Promise<void> {
  const steps = plan.filter(candidate => candidate.compensation && candidate.command)
  for (let round = 1; round <= COMPENSATION_ATTEMPTS; round += 1) {
    log.text += `\n[补偿] 第 ${round}/${COMPENSATION_ATTEMPTS} 轮\n`
    let roundOk = true
    for (const step of steps) {
      console.log(`[补偿] ${step.id}: ${step.title}`)
      log.text += `$ ${step.command}\n`
      const result = await deps.exec('bash', ['-c', step.command!], { cwd: root, timeoutMs: COMPENSATION_STEP_TIMEOUT_MS })
      log.text += `exit=${result.exitCode}\n${result.stdout}\n${result.stderr}\n`
      if (result.exitCode !== 0) {
        console.error(`补偿步骤失败: ${step.id}（exit ${result.exitCode}）`)
        roundOk = false
        break
      }
    }
    if (roundOk) return
    if (round < COMPENSATION_ATTEMPTS) await deps.sleep(COMPENSATION_DELAY_MS)
  }
  console.error('补偿序列三轮未全部通过——需人工按 updates-rollback-failed 语义处置（对照 .github/actions/updates-rollback-failed）')
}

export async function executePublishPlan(
  root: string,
  metadata: ReleaseMetadata,
  mode: PublishMode,
  plan: PublishStep[],
  deps: PublishExecutorDeps = defaultExecutorDeps,
): Promise<void> {
  await mkdir(join(root, LANE_DIR, metadata.version, 'gh'), { recursive: true })
  // P1-3：可变日志缓冲；补偿输出也追加进同一缓冲，finally 统一落盘。
  const log = { text: `publish ${metadata.version} mode=${mode} (${new Date().toISOString()})\n` }
  const runStep = async (step: PublishStep): Promise<ExecResult> => {
    console.log(`\n[执行] ${step.id}: ${step.title}`)
    if (step.note) console.log(`  # ${step.note}`)
    const attempts = step.retry?.attempts ?? 1
    const delayMs = step.retry?.delayMs ?? 0
    let last: ExecResult | undefined
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const suffix = attempts > 1 ? `（第 ${attempt}/${attempts} 次）` : ''
      log.text += `\n[执行] ${step.id}${suffix}\n$ ${step.command}\n`
      last = await deps.exec('bash', ['-c', step.command!], { cwd: root, timeoutMs: STEP_TIMEOUT_MS })
      log.text += `exit=${last.exitCode}\n${last.stdout}\n${last.stderr}\n`
      if (last.exitCode === 0) return last
      if (attempt < attempts) await deps.sleep(delayMs)
    }
    return last!
  }
  try {
    if (mode === 'github-draft') {
      const byId = (id: string): PublishStep => {
        const step = plan.find(candidate => candidate.id === id)
        if (!step) throw new Error(`Missing plan step: ${id}`)
        return step
      }
      // 复审非阻塞 2：fetch-releases 退出码不再被忽略——非零即中止。
      const fetched = await runStep(byId('fetch-releases'))
      if (fetched.exitCode !== 0) {
        throw new Error(`publish 步骤失败: fetch-releases`)
      }
      const select = await runStep(byId('select-draft'))
      if (select.exitCode !== 0 && !isDraftNotFound(select)) {
        throw new Error(`publish 步骤失败: select-draft`)
      }
      // P1-1：found 0 才先 create-draft 再重拉重选；已存在则跳过直接上传。
      for (const step of githubDraftStepsAfterSelect(plan, select.exitCode === 0)) {
        const result = await runStep(step)
        if (result.exitCode !== 0) throw new Error(`publish 步骤失败: ${step.id}`)
      }
    } else {
      for (const step of plan.filter(candidate => !candidate.manual && !candidate.compensation && candidate.command)) {
        if (step.gate === 'disk-headroom') {
          // P2-3：读 df 输出并按 <70% 判定，不过即在上传前拒绝。
          const result = await runStep(step)
          if (result.exitCode !== 0) throw new Error(`publish 步骤失败: ${step.id}`)
          const headroom = evaluateDiskHeadroom(result.stdout)
          if (!headroom.ok) {
            const message = `磁盘余量闸：服务器 releases 卷已用 ${headroom.usedPct ?? '未知'}%（上限 ${DISK_HEADROOM_LIMIT_PCT}%），发布器会拒绝——先在服务器清理（docker builder prune -f / docker image prune -f，勿动 updates-static:* 镜像）后重跑`
            console.error(message)
            log.text += `[闸] ${message}\n`
            throw new Error(message)
          }
          continue
        }
        const result = await runStep(step)
        if (result.exitCode !== 0 && step.id === CLEANUP_STAGING_STEP_ID) {
          // 清理失败不转补偿（显式优先于 triggersCompensation）：此刻 confirm
          // 已过、latest 已是新版本，rollback-failed 会把好版本回滚；.confirmed
          // 标记由 GitHub finalize 欠账清偿路径处理，暂存目录残留可在下一轮
          // 补偿（compensation-cleanup-staging）或人工清理。
          console.error(`清理远端暂存目录失败（非致命，不影响已确认的发布）：exit ${result.exitCode}`)
          continue
        }
        if (result.exitCode !== 0) {
          if (step.triggersCompensation) {
            console.error(`步骤失败: ${step.id}（exit ${result.exitCode}），转补偿序列`)
            await runCompensation(root, plan, log, deps)
          }
          throw new Error(`publish 步骤失败: ${step.id}`)
        }
      }
    }
  } finally {
    await deps.appendLog(root, `publish-${metadata.version}`, log.text)
  }
  console.log(`\n${mode} 执行完成。记账欠账（写入 record）：`)
  for (const debt of buildBookkeepingDebt(mode)) console.log(`  - ${debt}`)
}

// ---------------------------------------------------------------------------
// record 命令
// ---------------------------------------------------------------------------

async function runRecord(root: string, argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: 'string' },
      executed: { type: 'boolean' },
      debt: { type: 'string' },
      source: { type: 'string' },
      repository: { type: 'string' },
      tag: { type: 'string' },
      commit: { type: 'string' },
      version: { type: 'string' },
    },
    strict: true,
  })
  if (values.mode !== 'github-draft' && values.mode !== 'server-direct') {
    throw new Error('Usage: record --mode <github-draft|server-direct> [--executed] [--debt <逗号分隔追加欠账>]')
  }
  const metadata = await resolveMetadata(root, values)
  const versionDir = await laneVersionDir(root, metadata.version)
  // record 校验的是组装后的发布源（缺省 <lane>/<version>/release）。
  const sourceDir = resolve(values.source ?? join(versionDir, 'release'))
  await validateSource(sourceDir, {
    repository: metadata.repository,
    tag: metadata.tag,
    version: metadata.version,
    commitSha: metadata.commit,
  })
  const collectedDir = values.source
    ? sourceDir
    : join(versionDir, 'collected')
  const outcome = await runValidationCore(root, metadata, await pathExists(collectedDir) ? collectedDir : sourceDir)
  const selfCheck = await readJsonFile<{ items?: Record<string, CheckStatus> }>(join(root, LANE_DIR, 'self-check-latest.json'))
  const checks: CheckItem[] = Object.entries(selfCheck?.items ?? {}).map(([id, status]) => ({
    id,
    label: id,
    status: status ?? 'yellow',
    detail: '来自 self-check-latest.json',
  }))
  // P1-6/P2-11：交叉构建标注、导入资产、构建注记从构建/导入清单并入 record。
  const buildManifest = await readJsonFile<BuildManifest>(join(versionDir, 'build-manifest.json'))
  const importedManifest = await readJsonFile<ImportedAssetsManifest>(join(versionDir, 'imported-assets.json'))
  const record = buildReleaseRecord({
    metadata,
    mode: values.mode,
    recordedAt: new Date().toISOString(),
    executed: values.executed === true,
    checks,
    validation: outcome,
    extraDebts: values.debt ? values.debt.split(',').filter(entry => entry.trim() !== '') : [],
    ...(buildManifest?.crossBuiltTargets !== undefined ? { crossBuiltTargets: buildManifest.crossBuiltTargets } : {}),
    ...(importedManifest?.assets !== undefined ? { importedAssets: importedManifest.assets } : {}),
    ...(buildManifest?.notes !== undefined ? { notes: buildManifest.notes } : {}),
  })
  const recordPath = join(versionDir, 'record.json')
  await mkdir(versionDir, { recursive: true })
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`)
  console.log(`record 已写入: ${recordPath}`)
  console.log(`bookkeepingDebt: ${record.bookkeepingDebt.length} 项`)
  return 0
}

// ---------------------------------------------------------------------------
// 磁盘余量闸（P2-3，对齐 electron-release.yml「Check updates server disk headroom」）
// ---------------------------------------------------------------------------

/** 纯函数：读 `df -P <dir> | tail -1` 输出，第 5 列为用量百分比；解析不出=不过（fail closed）。 */
export function evaluateDiskHeadroom(
  dfOutput: string,
  limitPct: number = DISK_HEADROOM_LIMIT_PCT,
): { ok: boolean, usedPct: number | null } {
  const lines = dfOutput.trim().split('\n').filter(line => line.trim() !== '')
  const last = lines[lines.length - 1] ?? ''
  const columns = last.trim().split(/\s+/)
  const raw = columns[4] ?? ''
  if (!/^\d+%?$/.test(raw)) return { ok: false, usedPct: null }
  const usedPct = Number(raw.replace(/%$/, ''))
  return { ok: usedPct < limitPct, usedPct }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const USAGE = 'Usage: local-release-lane.ts <self-check|build|import-assets|validate|assemble|publish|record> [options]'

async function main(): Promise<void> {
  const [command = '', ...argv] = process.argv.slice(2)
  const root = await repoRootDir()
  switch (command) {
    case 'self-check':
      process.exitCode = await runSelfCheck(root)
      return
    case 'build':
      process.exitCode = await runBuild(root, argv)
      return
    case 'import-assets':
      process.exitCode = await runImportAssets(root, argv)
      return
    case 'validate':
      process.exitCode = await runValidate(root, argv)
      return
    case 'assemble':
      process.exitCode = await runAssemble(root, argv)
      return
    case 'publish':
      process.exitCode = await runPublish(root, argv)
      return
    case 'record':
      process.exitCode = await runRecord(root, argv)
      return
    default:
      throw new Error(USAGE)
  }
}

if (import.meta.main) await main()
