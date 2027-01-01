#!/usr/bin/env bun
/**
 * POO-494 — E2E 起跑环境预检（polo-ai-client-acceptance-facts SKILL.md §1 自检的脚本化；POO-680 起九项＝首项执行位 wow2-host＋八项环境）。
 *
 * 用法：
 *   bun scripts/e2e-preflight.ts --instance-root <路径> --worktree <路径> \
 *     [--require-model <modelId>]… [--port <端口>]… [--space-id <uuid>] \
 *     [--build-cmd <命令>] [--log-dir <目录>] [--staging-base-url <url>]
 *
 * 输出：逐项 JSON 行 {id, status: "pass"|"autofixed"|"blocked", detail}，
 * 末行四字段汇总（总结论 / 检查项数与通过数 / blocked 清单 / 日志文件路径）。
 * 退出码：全绿或全部自愈成功 = 0；任何 blocked = 2。
 *
 * 检查项与分级行为（对应 SKILL.md §1）：
 *   wow2-host（POO-680，新增首项、最先执行；其后八项为 POO-494 原有项，语义与顺序零变化）
 *                   验收执行位判定：wow2 主力、本机兜底。任何 ssh 探测前先自识别——本机
 *                   主机名 = wowdeMac-mini.local 或存在标记文件 ~/polo-acceptance/.wow2-host-marker
 *                   → 直接 pass（detail=host=wow2(self) probe skipped），不发 ssh。否则跑
 *                   四条探针，每条 ssh 包 12s 进程级硬超时（spawnSync timeout 到点 kill 子
 *                   进程；ConnectTimeout=5 只盖建连，命令执行由硬超时兜底；严禁复用自愈跑器
 *                   的 600s）：①可达（ssh wow2 true）②负载（uptime 解析 load1，超过
 *                   POO_ACCEPTANCE_WOW2_MAX_LOAD 缺省 4.0 → 兜底）③重活（ps 命中
 *                   release-gate.sh / run-test-lanes.sh / electron:build / vite build /
 *                   bun run build → 兜底原因带进程行）④并发（launch-wrapper.cjs 实例数达
 *                   POO_ACCEPTANCE_WOW2_MAX_CONCURRENT 缺省 3 → 兜底原因带当前计数）。
 *                   四条全过 = pass（detail 含 host=wow2 load=<load1> instances=<n>）；任一
 *                   不过或探针异常 = 仍 pass（detail=host=local fallback=<具体原因>，兜底不是
 *                   失败、不影响退出码）。POO_ACCEPTANCE_FORCE_HOST：=local 恒 pass
 *                   （host=local fallback=forced by env）；=wow2 走探测且 detail 追加 forced，
 *                   强制而任一探针不过或探针异常即 blocked（人点名的强需求不静默降级）；
 *                   非法值 → blocked（沿用非法值拒绝不静默惯例）。注入面 PreflightOptions.wow2Host 供进程内
 *                   测试与程序化调用方注入良性 stub（传了就不走默认探针）；子进程测试用
 *                   POO_E2E_PREFLIGHT_WOW2_STUB + _ACK（镜像第 8 项旋钮模式，缺省 unset =
 *                   真探针；被设但缺 ACK = fail-closed blocked 并提前收口）。探针本体
 *                   probeWow2Host 可独立调用（只 ssh 四条、无账号登录；runner 形参缺省真
 *                   跑器、可注入假跑器供单测逐分支钉测），供 U4 并发实测
 *                   单独取并发计数证据（不整跑 runPreflight——staging-config 项会真实登录）。
 *   dir-realpath    实例目录/工作树必须 realpath（软链 → autofixed 改用真实路径继续）
 *   build-freshness 构建产物 vs 源树新鲜度 + 生产形态证明。陈旧 → 自动重构建并显式
 *                   检查退出码（非 0 或拿不到退出码一律 blocked——BUILD_EXIT=1 被吞
 *                   假绿是实证坑）；重构建在第 1 项解析后的真实路径执行——构建脚本
 *                   相对自身所在树解析（import.meta.dir/ROOT_DIR 与 cwd 无关），以
 *                   真实路径为 cwd 跑 worktree 自己的 scripts，产物确定落本候选树，
 *                   报告路径与产物路径一致，避免软链歧义（原「esbuild 相对 --alias
 *                   因此指向本树」的说法有误：alias 锚定在脚本所在树，不随 cwd 变）。
 *                   产物「新鲜」还不够：mtime 比较对 dev 形态是盲的（electron-dev.ts
 *                   把 main 与 E2E preload 写进同一 dist、watch 产物比源新，dev 产物
 *                   mtime 永远新鲜但不是生产形态）——所以新鲜之后追加跑既有
 *                   `bun run scripts/assert-production-electron-output.ts
 *                   --require-output` 作为生产形态证明（dev 构建无 dist/renderer/*.html
 *                   会 fail-closed），不通过 → 重构建；重构建后仍不通过 → blocked。
 *                   重构建排在依赖安装之后（client-driving.md §1.3：native worker 包
 *                   没链接时构建「成功」但跑的是别的旧产物）。
 *   worker-link     messaging-whatsapp/wechat-worker 产物存在且 realpath 指向本候选树
 *                   （外指/缺失 → autofixed 重建链接后重检，仍坏 → blocked）；
 *                   本项先于 build-freshness 执行，保证 bun install 先于构建
 *   staging-config  --require-model 列表按 staging-admin-verification.md §2 只读检测是否点亮
 *                   （缺 → blocked 并列出缺项；点亮动作由调用方 Agent 按绿单自主完成后重跑，
 *                   本脚本绝不写任何 staging 配置；--staging-base-url 指向生产主机
 *                   直接拒绝，账号档案必须 0600，fetch 全程 30s 超时且拒绝跟随
 *                   重定向（redirect: 'error'，含密码请求体不得重发））
 *   port-free       lsof 检查端口占用；被占 → blocked 并输出占用者 pid 与 cwd，
 *                   任何情况下不 kill 进程
 *   open-external-guard（POO-544）
 *                   读 --worktree 下 apps/electron/e2e/live-admin/launch.ts 源码，静态断言
 *                   WRAPPER_SOURCE 内嵌 shell.openExternal 拦截（录制不真开）与 wrapper
 *                   config 的 open_external_log 接线；任一缺失 → blocked（旧候选树不起跑：
 *                   验收实例会把 polo-admin /desktop-login?flow=… 页真开进用户日常浏览器）
 *   connector-identity（POO-546）
 *                   连接器身份夹具保活。夹具根 = POLO_ACCEPTANCE_CONNECTOR_IDENTITIES_DIR
 *                   或 ~/.polo-acceptance/connector-identities（唯一出处：
 *                   apps/electron/e2e/live-admin/connector-identity-paths.ts，与 launch 侧
 *                   同一解析规则）；不存在/无可识别身份 → pass 跳过。lark-cli 只用随包
 *                   （POLO_AI_RESOURCES_BASE 或 <候选树>/apps/electron 下
 *                   resources/bin/<platform>-<arch>/lark-cli，与产品驱动同一条规则）——不回落
 *                   PATH（审查 P2-1：PATH 上的版本与建立夹具时不一致会读不懂凭据，真机实证
 *                   1.0.98 读不动 1.0.101 建的身份）；未安装 → pass 写明候选路径并提示不要改用
 *                   PATH 版本。feishu 身份跑 `lark-cli auth status --json`（HOME/XDG_CONFIG_HOME
 *                   指到身份目录，30s 超时）：tokenStatus=valid → pass；needs_refresh 且刷新
 *                   凭据未过期（或状态未知）→ 发一次保活调用（60s 超时，显式 --as user）之后
 *                   一律复检（G3：搜索被拒不代表令牌没刷新），复检变 valid → autofixed，仍失败
 *                   才按调用结果选原因（退出非 0 → 「保活调用退出码 N」；退出 0 但信封 ok:false →
 *                   「保活调用未成功（工具返回 ok:false）」；其余 → 「保活后令牌仍未刷新」）。
 *                   读不出按原因分流（审查 P1-2，全部仍 pass 不阻塞、不误导去重新授权）：退出码
 *                   拿不到 → 「工具超时或无法执行」；退出码非 0 → 「状态查询退出码 N」；输出无法
 *                   解析 → 「输出无法解析」；工具报 missing/缺 user → 「工具读不出这份身份」，
 *                   成因并列未完成授权、授权已被撤销、工具版本与建立夹具时不一致（G2：锁定版本
 *                   可读且与当前不同才点名版本不一致）。只有刷新凭据明确已过期才报「身份夹具
 *                   已失效」与采集处置。本项永远不阻塞
 *                   且整项包 try/catch 兜底（审查 P3-6：内部错误也落 pass，绝不拖垮整次预检）。
 *                   输出卫生（审查 P2-2）：tokenStatus 走白名单、时间经 Date.parse 校验后
 *                   toISOString，detail/notes 只含平台、状态、ISO 时间、白名单版本串与固定文案，
 *                   CLI 原文/令牌/结果内容一律不透传。
 *                   同一项内追加授权窗登录态夹具（POO-588）的离线验活：夹具分区 =
 *                   <夹具根>/feishu/auth-partition/（唯一出处
 *                   apps/electron/e2e/live-admin/connector-auth-partition.ts，只读 Cookies 的
 *                   有效期字段、不解密不读值）。缺失 → pass「无授权窗登录态夹具（首次使用先
 *                   登录一次采集）」；有效 → pass 报最早过期时间；已过期 → pass 但明确提示
 *                   处置（重新登录一次采集，只影响需要授权窗登录态的旅程）；读不出 → pass 写明
 *                   可能原因。与 lark-cli 保活共用「永远不阻塞 + try/catch 兜底」。
 *                   POO-666 例外：显式 --require-feishu-fullchain 时第 7 项追加两条可阻塞
 *                   判定（随包 lark-cli 在场且版本=锁定、授权窗登录态夹具②有效），仅飞书
 *                   全链旅程使用；不传旗标的调用方行为逐字不变。
 *   acceptance-browser（POO-547）
 *                   解析测试专用浏览器 Chrome for Testing（缺则自动装进
 *                   ~/Library/Caches/polo-acceptance/；装成功或缓存可用 = pass；失败且无
 *                   缓存 = blocked 并给手动安装命令）；跑一次 sweep 清会话掐断遗留（清掉
 *                   几条写进 detail）；list-unmanaged 的结果作为非阻断提醒写进 detail
 *                   （「发现 N 个非入口启动的验收浏览器」，只提醒不关）
 *
 * 检测本体目标 ≤1 分钟（第 7 项保活最长约 90 秒：状态查询 30s + 保活调用 60s；
 * 新增首项 wow2-host 的 ssh 探针每条独立 12s 硬超时、顺序判定首个不过即兜底，
 * 不可达时 5s 建连超时即收；自愈触发的重构建/重装时间不计入检测，见日志 detection_ms）。
 */

import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import {
  listUnmanagedAndStrandedChrome,
  resolveAcceptanceBrowser,
  sweepAcceptanceBrowsers,
  type UnmanagedChromeReport,
} from '../apps/electron/e2e/live-admin/acceptance-browser.ts'
import { formatGateSummary } from './gate-summary.ts'
// POO-546 审查修复（P3-4）：夹具根解析与环境变量名的唯一出处（与 launch 侧共用同一模块）。
import {
  CONNECTOR_IDENTITIES_DIR_ENV,
  connectorCliPathFor,
  resolveConnectorIdentitiesDir,
} from '../apps/electron/e2e/live-admin/connector-identity-paths.ts'
// POO-588：授权窗登录态夹具的验活口径在分区模块（与 launch 播种/回采共用同一份）。
import { inspectFixtureAuthPartition } from '../apps/electron/e2e/live-admin/connector-auth-partition.ts'

// 原样再导出：既有导入方（scripts/__tests__/e2e-preflight.test.ts 等）不变。
export { CONNECTOR_IDENTITIES_DIR_ENV, resolveConnectorIdentitiesDir }

export type PreflightStatus = 'pass' | 'autofixed' | 'blocked'

export interface PreflightItem {
  id: string
  status: PreflightStatus
  detail: string
}

/** 同步命令跑器：exitCode=null 表示无法确认退出码（按 blocked 处理）。 */
export interface SyncRunResult {
  exitCode: number | null
  stdout: string
  stderrTail: string
}
export type SyncRunner = (cmd: string[], cwd: string) => SyncRunResult

/**
 * 自愈/检查命令的上限：maxBuffer 防 ENOBUFS 把成功构建读成 exitCode=null 假
 * blocked（已实证方向）；timeout 兜底挂死命令（10 分钟，超时 killSignal 结束，
 * exitCode=null → blocked，fail-closed）。
 */
export const RUNNER_MAX_BUFFER_BYTES = 64 * 1024 * 1024
export const RUNNER_TIMEOUT_MS = 600_000

export const defaultRunner: SyncRunner = (cmd, cwd) => {
  const res = spawnSync(cmd[0], cmd.slice(1), {
    cwd,
    encoding: 'utf8',
    maxBuffer: RUNNER_MAX_BUFFER_BYTES,
    timeout: RUNNER_TIMEOUT_MS,
  })
  if (res.error) return { exitCode: null, stdout: '', stderrTail: String(res.error) }
  return {
    exitCode: res.status,
    stdout: res.stdout ?? '',
    stderrTail: (res.stderr ?? '').trim().split('\n').slice(-8).join('\n'),
  }
}

export interface StagingQueryInput {
  baseUrl: string
  spaceId?: string
  models: string[]
  /** 可注入更短超时（测试用）；缺省 30s（STAGING_FETCH_TIMEOUT_MS） */
  fetchTimeoutMs?: number
}
export interface StagingQueryResult {
  lit: string[]
  missing: string[]
  /** 只读查询失败/缺前置时的一句话说明；成功时缺省 */
  note?: string
  /**
   * 验收账号探针结果（第 4 项恒跑）：checked 是登录成功的档案名；ok=false 时 note 说明
   * 哪个档案为何登不上。单测注入的旧 stub 不带本字段，按「未回报」处理、不拦。
   */
  accounts?: { ok: boolean; checked: string[] }
}
export type StagingQuery = (input: StagingQueryInput) => Promise<StagingQueryResult>

/** 第 8 项（POO-547）的三件探测：解析浏览器 / sweep / list-unmanaged（单测注入 stub）。 */
export interface AcceptanceBrowserProbe {
  resolveBrowser?: () => Promise<{ version: string; binary: string; note?: string }>
  sweep?: () => Promise<{
    cleaned: number
    closed: number
    /** 启动方已退出且无连接、立刻按关闭流程收掉的条数。 */
    closedOrphaned?: number
    kept: number
    pidReused?: number
    invalid?: number
    /** 宽限期内不动的条目（pid 与启动时间）：预检日志行列出，方便人看见。 */
    keptEntries?: ReadonlyArray<{ pid: number; startedAt?: string | null }>
  }>
  listUnmanaged?: () => Promise<UnmanagedChromeReport>
}

/** 默认真实现：走验收浏览器统一入口（acceptance-browser.ts）。 */
export const defaultAcceptanceBrowserProbe: Required<AcceptanceBrowserProbe> = {
  resolveBrowser: async () => {
    const resolved = await resolveAcceptanceBrowser()
    return { version: resolved.version, binary: resolved.binary, ...(resolved.note ? { note: resolved.note } : {}) }
  },
  sweep: async () => {
    const result = await sweepAcceptanceBrowsers()
    return {
      cleaned: result.cleaned,
      closed: result.closed,
      closedOrphaned: result.closedOrphaned,
      kept: result.kept,
      pidReused: result.pidReused,
      invalid: result.invalid,
      keptEntries: result.entries
        .filter((entry) => entry.action === 'kept')
        .map((entry) => ({ pid: entry.pid, startedAt: entry.startedAt ?? null })),
    }
  },
  listUnmanaged: async () => listUnmanagedAndStrandedChrome(),
}

/**
 * 测试旋钮（同 PRODUCTION_SHAPE_CMD_ENV 惯例）：`POO_E2E_PREFLIGHT_AB_STUB` 设了、且配套
 * 确认变量 `POO_E2E_PREFLIGHT_AB_STUB_ACK=1` 也在（只有测试会同时设两个），第 8 项才换内置
 * 假探测（固定版本、sweep 零清理、无非受管浏览器），单测跑真脚本时不查清单、不下载、不真
 * sweep——真探测会动本机缓存甚至网络下载 150MB，且 sweep 会碰他线会话的归属记录。
 * 只设旋钮不设确认（真实运行被误设/残留）→ 第 8 项 fail-closed 判不通过并说明，绝不假绿。
 * 正常使用两个都不要设置。
 */
export const ACCEPTANCE_BROWSER_STUB_ENV = 'POO_E2E_PREFLIGHT_AB_STUB'
export const ACCEPTANCE_BROWSER_STUB_ACK_ENV = 'POO_E2E_PREFLIGHT_AB_STUB_ACK'
const stubbedAcceptanceBrowserProbe: Required<AcceptanceBrowserProbe> = {
  resolveBrowser: async () => ({ version: '159.0.8154.112-stub', binary: '/bin/echo' }),
  sweep: async () => ({ cleaned: 0, closed: 0, closedOrphaned: 0, kept: 0 }),
  listUnmanaged: async () => ({ unmanaged: [], stranded: [] }),
}

export const DEFAULT_STAGING_BASE_URL = 'https://staging.admin.z-h-ai.com/'
export const DEFAULT_BUILD_CMD = 'bun run electron:build'

/**
 * 生产形态证明命令（既有脚本，--require-output 断言渲染页/补丁形状/预算全过；
 * dev 构建无 dist/renderer/*.html 会 fail-closed）。POO_E2E_PREFLIGHT_SHAPE_CMD
 * 仅供测试替换成假命令（同 POO_LANE_TEST_BIN 惯例），覆盖时打醒目横幅（stdout +
 * 日志）、明细行与日志头打印实际生效的命令，正常使用不要设置。
 */
export const PRODUCTION_SHAPE_CMD =
  'bun run scripts/assert-production-electron-output.ts --require-output'
export const PRODUCTION_SHAPE_CMD_ENV = 'POO_E2E_PREFLIGHT_SHAPE_CMD'

/** dev/E2E 形态下客户端按 cwd 解析的 native worker 产物（apps/electron/src/main/index.ts）。 */
export const WORKER_PACKAGES = [
  { id: 'messaging-whatsapp-worker', buildCmd: 'bun run build:wa-worker' },
  { id: 'messaging-wechat-worker', buildCmd: 'bun run build:wechat-worker' },
]

// ---------------------------------------------------------------------------
// 新增首项（POO-680 U1）：wow2-host 验收执行位判定（wow2 主力、本机兜底）
// ---------------------------------------------------------------------------

/** 注入面（评审 P1-1）的本项判定结果：blocked=true 组装成 blocked 项，否则 pass。 */
export interface Wow2HostVerdict {
  host: 'wow2' | 'local'
  detail: string
  /** 只有人点名 FORCE=wow2 而任一探针不过或探针异常、FORCE 非法值、或旋钮误设时为 true；兜底一律不 blocked。 */
  blocked?: boolean
  /**
   * 仅当 env 旋钮真生效（内置假探测真的产出了本项结果：旋钮+ACK 已设、无注入优先、
   * FORCE 未短路）时为 true——[STUB] 横幅、明细前缀与汇总标记段只认它，不认旋钮本身
   * （评审 P2-5：FORCE=local 短路与注入探针优先都绕过了假探测，标签跟着结果走）。
   */
  stubUsed?: boolean
}
/** 可注入的 wow2-host 探测；缺省走 defaultWow2HostChain（自识别 + 四条 ssh 探针）。 */
export type Wow2HostProbe = () => Promise<Wow2HostVerdict>

export const WOW2_FORCE_HOST_ENV = 'POO_ACCEPTANCE_FORCE_HOST'
export const WOW2_MAX_LOAD_ENV = 'POO_ACCEPTANCE_WOW2_MAX_LOAD'
export const WOW2_MAX_CONCURRENT_ENV = 'POO_ACCEPTANCE_WOW2_MAX_CONCURRENT'
export const DEFAULT_WOW2_MAX_LOAD = 4.0
export const DEFAULT_WOW2_MAX_CONCURRENT = 3

/**
 * 测试旋钮（镜像 POO_E2E_PREFLIGHT_AB_STUB+_ACK 模式）：`POO_E2E_PREFLIGHT_WOW2_STUB`
 * 设了、且配套确认变量 `POO_E2E_PREFLIGHT_WOW2_STUB_ACK=1` 也在，首项才换内置假探测
 * （固定 wow2 可用，不 ssh、不碰网），单测跑真脚本时不探测真 wow2。只设旋钮不设确认
 * （真实运行被误设/残留）→ 首项 fail-closed 判不通过并提前收口，绝不假绿。
 * 正常使用两个都不要设置。
 */
export const WOW2_STUB_ENV = 'POO_E2E_PREFLIGHT_WOW2_STUB'
export const WOW2_STUB_ACK_ENV = 'POO_E2E_PREFLIGHT_WOW2_STUB_ACK'

/** wow2 自识别主机名（验收主力机的本机名）。 */
export const WOW2_SELF_HOSTNAME = 'wowdeMac-mini.local'
/** wow2 自识别标记文件：存在即视为本机就是 wow2（与主机名判定任一命中即可）。 */
export const WOW2_SELF_MARKER = join(homedir(), 'polo-acceptance', '.wow2-host-marker')

/** 任何 ssh 探测前先判「自己就在 wow2 上」：主机名或标记文件任一命中，直接 pass 不发 ssh。 */
export function isWow2Self(): boolean {
  if (hostname() === WOW2_SELF_HOSTNAME) return true
  return existsSync(WOW2_SELF_MARKER)
}

/**
 * wow2 探针的进程级硬超时：每条 ssh 独立 12s（spawnSync timeout 到点按 killSignal
 * 结束子进程、exitCode=null → 该条按失败分流）。ConnectTimeout=5 只盖建连阶段，命令
 * 执行阶段由这里兜底；严禁改用自愈跑器的 RUNNER_TIMEOUT_MS（600s）——探针挂 10 分钟
 * 会把整次预检拖穿检测预算。
 */
export const WOW2_SSH_TIMEOUT_MS = 12_000
export const WOW2_SSH_CONNECT_TIMEOUT_SECONDS = 5

export interface Wow2ProbeRun {
  exitCode: number | null
  stdout: string
  stderrTail: string
}
export type Wow2SshRunner = (cmd: string[]) => Wow2ProbeRun

export const defaultWow2SshRunner: Wow2SshRunner = (cmd) => {
  const res = spawnSync(cmd[0], cmd.slice(1), {
    encoding: 'utf8',
    timeout: WOW2_SSH_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  })
  if (res.error) {
    // 进程级硬超时到点（SIGKILL）把错误码带出去，探针兜底 detail 能带就带（评审 P2-3，
    // 如「ssh 超时（12s，ETIMEDOUT）」）；拿不到错误码就原样回传错误串。
    const errCode = (res.error as { code?: string }).code
    const timedOut = res.signal === 'SIGKILL' || errCode === 'ETIMEDOUT'
    return {
      exitCode: null,
      stdout: '',
      stderrTail: timedOut
        ? `ssh 超时（${Math.round(WOW2_SSH_TIMEOUT_MS / 1000)}s，${errCode ?? res.signal ?? 'unknown'}）`
        : String(res.error),
    }
  }
  return {
    exitCode: res.status,
    stdout: res.stdout ?? '',
    stderrTail: (res.stderr ?? '').trim().split('\n').slice(-4).join('\n'),
  }
}

/**
 * 四条探针共用的 ssh 参数前缀（RemoteCommand=none 防远端 shell 配置劫持非交互会话；
 * RequestTTY=no 显式禁远端 TTY 分配）。依赖 wow2 块无 ProxyJump/ControlPersist——
 * spawnSync 超时只杀直接子进程，ssh 配置加链路代理会留孤儿（评审 P2-3）。
 */
const WOW2_SSH_BASE_ARGS = [
  'ssh',
  '-o',
  'RemoteCommand=none',
  '-o',
  'BatchMode=yes',
  '-o',
  'RequestTTY=no',
  '-o',
  `ConnectTimeout=${WOW2_SSH_CONNECT_TIMEOUT_SECONDS}`,
]

const WOW2_HEAVY_PROCS_CMD =
  'ps -Ao args= | grep -E "release-gate\\.sh|run-test-lanes\\.sh|electron:build|vite build|bun run build" | grep -v grep'
const WOW2_CONCURRENT_PROCS_CMD = 'ps -Ao args= | grep "launch-wrapper.cjs" | grep -v grep | wc -l'

/** 探针没全过时的统一兜底 verdict（兜底不是失败，绝不 blocked、不影响退出码）。 */
const wow2Fallback = (reason: string): Wow2HostVerdict => ({ host: 'local', detail: `host=local fallback=${reason}` })

/**
 * 探测失败原因补跑器错误线索（评审 P2-3）：exitCode=null（超时/无法执行）且 stderrTail
 * 有内容时附加；拿不到（stderrTail 空或退出码非 null）保持现样。
 */
function withRunnerErrorDetail(reason: string, result: Wow2ProbeRun): string {
  if (result.exitCode !== null || result.stderrTail.trim() === '') return reason
  return `${reason}，${result.stderrTail.trim().slice(0, 120)}`
}

/** 阈值/上限 env 解析：缺省或读不出非负数 → 用缺省值（软旋钮不静默改判级）。 */
function parseWow2Threshold(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/**
 * 四条 ssh 探针本体（POO-680 U1；导出供 U4 并发实测单独调用）：①可达 ②负载
 * （load1 ≤ 上限）③无重活进程 ④并发实例数 < 上限，顺序判定、首个不过即兜底。
 * 只做 ssh 四条探测、不做任何账号登录——U4 取并发计数证据时直接调本函数（完整
 * runPreflight 的 staging-config 项会真实登录账号，会在三实例并发运行期间把实例
 * 登录态踢掉，不能整跑）。自识别与强制开关不在这里：它们包在预检项组装层
 * （defaultWow2HostChain / resolveWow2HostVerdict）外侧，所以在本机（含 wow2 自己）
 * 调本函数也照跑 ssh 四条、拿得到 instances 计数。单测一律注入 wow2Host、用
 * env 旋钮，或直接给本函数注入假 runner，不跑真探针、不 ssh 真 wow2。
 */
export const probeWow2Host = async (runner: Wow2SshRunner = defaultWow2SshRunner): Promise<Wow2HostVerdict> => {
  // a. 可达：不通则 b/c/d 同样不可能通，直接兜底。
  const reachable = runner([...WOW2_SSH_BASE_ARGS, 'wow2', 'true'])
  if (reachable.exitCode !== 0) {
    return wow2Fallback(withRunnerErrorDetail(`wow2 不可达（ssh exit ${reachable.exitCode ?? 'unknown'}）`, reachable))
  }
  // b. 负载：load1 超过阈值 → 兜底。
  const maxLoad = parseWow2Threshold(process.env[WOW2_MAX_LOAD_ENV], DEFAULT_WOW2_MAX_LOAD)
  const uptime = runner([...WOW2_SSH_BASE_ARGS, 'wow2', 'uptime'])
  const load1 = uptime.exitCode === 0 ? /load averages?:\s*([\d.]+)/i.exec(uptime.stdout)?.[1] : undefined
  if (load1 === undefined) {
    return wow2Fallback(withRunnerErrorDetail(`uptime 读不出 load1（ssh exit ${uptime.exitCode ?? 'unknown'}）`, uptime))
  }
  if (Number.parseFloat(load1) > maxLoad) {
    return wow2Fallback(`wow2 负载超上限 load1=${load1} > ${maxLoad}`)
  }
  // c. 重活：远端管道「有命中」exit 0（stdout 带进程行）、「无命中」grep exit 1 且
  //    stdout 为空——那才叫干净；其余非 0（ssh 失败 255 等）或拿不到退出码（超时
  //    null）都是探针本身失败，按探测失败兜底，绝不把「探不动」当「无重活」放行
  //    （评审 P1-2）。
  const heavy = runner([...WOW2_SSH_BASE_ARGS, 'wow2', WOW2_HEAVY_PROCS_CMD])
  const heavyLines = heavy.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (heavy.exitCode === 0 && heavyLines.length > 0) {
    return wow2Fallback(`wow2 有重活进程：${heavyLines.slice(0, 3).map((line) => line.slice(0, 120)).join('；')}`)
  }
  const heavyClean = heavy.exitCode === 1 && heavyLines.length === 0
  if (!heavyClean) {
    return wow2Fallback(withRunnerErrorDetail(`重活探测失败（ssh exit ${heavy.exitCode ?? 'unknown'}）`, heavy))
  }
  // d. 并发：launch-wrapper.cjs 实例数达到上限 → 兜底，原因带当前计数。
  const maxConcurrent = parseWow2Threshold(process.env[WOW2_MAX_CONCURRENT_ENV], DEFAULT_WOW2_MAX_CONCURRENT)
  const counter = runner([...WOW2_SSH_BASE_ARGS, 'wow2', WOW2_CONCURRENT_PROCS_CMD])
  const instances = counter.exitCode === 0 ? Number.parseInt(counter.stdout.trim(), 10) : Number.NaN
  if (!Number.isFinite(instances)) {
    return wow2Fallback(withRunnerErrorDetail(`实例计数读不出（ssh exit ${counter.exitCode ?? 'unknown'}）`, counter))
  }
  if (instances >= maxConcurrent) {
    return wow2Fallback(`wow2 并发实例已达上限（当前 ${instances}，上限 ${maxConcurrent}）`)
  }
  return { host: 'wow2', detail: `host=wow2 load=${load1} instances=${instances}` }
}

/**
 * 预检首项的默认真实现：先自识别（命中即 wow2(self)、不发 ssh），否则跑
 * probeWow2Host 的四条 ssh 探针。
 */
export const defaultWow2HostChain: Wow2HostProbe = async () => {
  if (isWow2Self()) {
    return { host: 'wow2', detail: 'host=wow2(self) probe skipped' }
  }
  return probeWow2Host()
}

/** 内置假探测（env 旋钮专用）：固定 wow2 可用，不 ssh、不碰网。 */
export const stubbedWow2HostProbe: Wow2HostProbe = async () => ({
  host: 'wow2',
  detail: 'host=wow2(stub) probe skipped（内置测试假探测：固定 wow2 可用）',
})

/**
 * 首项判定组装（POO-680 U1）：强制开关 → 选探针（注入 > env stub > 默认链）→
 * 探针异常按兜底（本项 fail-open，只记类名不带原文）→ FORCE=wow2 的 blocked/forced
 * 收口。注入面（评审 P1-1 核心）：传了 wow2Host 就用注入结果组装本项、不走默认探针。
 */
export async function resolveWow2HostVerdict(
  wow2Host: Wow2HostProbe | undefined,
  wow2Stubbed: boolean,
): Promise<Wow2HostVerdict> {
  const force = process.env[WOW2_FORCE_HOST_ENV]?.trim()
  if (force === 'local') {
    return { host: 'local', detail: 'host=local fallback=forced by env' }
  }
  if (force !== undefined && force !== '' && force !== 'wow2') {
    return {
      host: 'local',
      blocked: true,
      detail: `${WOW2_FORCE_HOST_ENV} 非法值「${force}」：只接受 local 与 wow2——非法值拒绝不静默`,
    }
  }
  const forced = force === 'wow2'
  // 评审 P2-5：env 旋钮只在真被采用（无注入优先）时才算生效——注入探针优先时旋钮
  // 没生效，FORCE=local/非法值短路时假探测根本没跑，都不加 [STUB] 标记。
  const usingStubProbe = wow2Stubbed && wow2Host === undefined
  let verdict: Wow2HostVerdict
  try {
    const probe = wow2Host ?? (usingStubProbe ? stubbedWow2HostProbe : defaultWow2HostChain)
    verdict = await probe()
  } catch (error) {
    const errName = error instanceof Error ? error.name : 'Unknown'
    verdict = wow2Fallback(`探针异常（${errName}）`)
  }
  if (usingStubProbe) verdict = { ...verdict, stubUsed: true }
  if (forced && verdict.host === 'local' && verdict.blocked !== true) {
    // 人点名的强需求不静默降级：FORCE=wow2 而探测落到本机 → blocked。
    const inner = verdict.detail.replace(/^host=local fallback=/, '')
    return {
      host: 'local',
      blocked: true,
      detail: `${WOW2_FORCE_HOST_ENV}=wow2 但 ${inner}——人点名的强需求不静默降级`,
    }
  }
  if (forced && verdict.host === 'wow2' && !verdict.detail.includes(' forced')) {
    return { ...verdict, detail: `${verdict.detail} forced` }
  }
  return verdict
}

export interface PreflightOptions {
  instanceRoot: string
  worktree: string
  requireModels: string[]
  ports: number[]
  spaceId?: string
  buildCmd?: string
  logDir?: string
  stagingBaseUrl?: string
  /** 假服务验收（launch.ts --fake-admin）：第 4 项不连 staging、不读账号档案，直接跳过。 */
  fakeAdmin?: boolean
  /** 可注入：命令跑器（单测用 stub，不真跑构建） */
  runner?: SyncRunner
  /** 可注入：staging 只读查询（单测用 stub，不真连 staging） */
  queryStaging?: StagingQuery
  /** 第 7 项可注入：连接器身份夹具根目录；缺省按 POLO_ACCEPTANCE_CONNECTOR_IDENTITIES_DIR / 默认路径解析（POO-546） */
  connectorIdentitiesDir?: string
  /** 第 7 项可注入：lark-cli 路径（null=按找不到处理）；缺省按随包候选路径存在性解析，不回落 PATH（G7） */
  connectorCliPath?: string | null
  /** 第 7 项可注入：lark-cli 命令跑器（单测假 CLI） */
  connectorCliRunner?: CliRunner
  /** 可注入：验收浏览器三件探测（单测用 stub，不真解析/不真 sweep，POO-547） */
  acceptanceBrowser?: AcceptanceBrowserProbe
  /**
   * POO-680 U1：可注入 wow2-host 执行位判定（进程内测试与程序化调用方注入良性 stub，
   * 不 ssh、不碰网）。传了就用注入结果组装首项、不走默认探针（自识别+四条 ssh 探针）。
   */
  wow2Host?: Wow2HostProbe
  /** 可注入的时钟（毫秒时间戳），缺省 Date.now；单测用它把自愈/检测计时定死，不依赖真实时间。 */
  now?: () => number
  /**
   * POO-666：飞书全链旅程显式旗标（缺省 false，行为逐字不变）。开启时第 7 项追加两条
   * 可阻塞判定：随包 lark-cli 不在或版本≠锁定版本 → blocked；授权窗登录态夹具②缺失/
   * 已过期 → blocked。身份夹具①存在性仍由 launch.ts 的 SEED_CONNECTORS_MISSING 兜。
   * 只有飞书全链旅程（apps/electron/e2e/poo666-fullchain）用这个旗标；其余调用方
   * 「第 7 项永不阻塞」的口径逐字不变。
   */
  requireFeishuFullchain?: boolean
}

export interface PreflightReport {
  items: PreflightItem[]
  /** 四字段汇总行（与逐项 JSON 一起输出） */
  summaryLine: string
  exitCode: 0 | 2
  logPath: string
  /** 自愈后实际生效的路径（realpath 解析后） */
  effectiveInstanceRoot: string
  effectiveWorktree: string
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

export function isInsideDir(dir: string, candidate: string): boolean {
  const base = dir.endsWith(sep) ? dir : dir + sep
  return candidate === dir || candidate.startsWith(base)
}

/** 源树新鲜度扫描要跳过的目录名（生成物/依赖不是“源树”）。 */
const FRESHNESS_SKIP_DIRS = new Set([
  'node_modules', 'dist', 'out', 'build', 'release', 'generated', '.git', '.turbo', '.gate-cache',
])

/** 新鲜度扫描跳过的文件：测试文件的改动不影响产物新鲜度（改测试不用重构建）。 */
function isTestFile(name: string): boolean {
  return /\.test\.tsx?$/.test(name)
}

/** 找出 mtime 晚于 threshold 的源文件；凑够 50 个即可判定陈旧，提前收口。 */
export function findSourcesNewerThan(root: string, thresholdMs: number, limit = 50): string[] {
  const newer: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (newer.length >= limit || depth > 12) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (FRESHNESS_SKIP_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
      } else if (entry.isFile()) {
        if (isTestFile(entry.name)) continue
        try {
          if (statSync(full).mtimeMs > thresholdMs) newer.push(full)
        } catch {
          /* 消失的文件不参与判定 */
        }
        if (newer.length >= limit) return
      }
    }
  }
  walk(root, 0)
  return newer
}

/**
 * 构建产物 vs 源树的新鲜度判定：产物缺失或存在更新的源文件 = 陈旧。
 * 目录扫描之外，直接点名构建输入 vite.config.ts 与 package.json——它们的改动
 * 影响产物但不在任何 src/ 根下。
 */
export function inspectBuildFreshness(
  worktree: string,
): { fresh: boolean; artifact: string; newerSources: string[] } {
  const artifact = join(worktree, 'apps', 'electron', 'dist', 'main.cjs')
  let artifactMs: number
  try {
    artifactMs = statSync(artifact).mtimeMs
  } catch {
    return { fresh: false, artifact, newerSources: [] }
  }
  const sourceRoots = [join(worktree, 'apps', 'electron', 'src')]
  const packagesDir = join(worktree, 'packages')
  try {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) sourceRoots.push(join(packagesDir, entry.name, 'src'))
    }
  } catch {
    /* 没有 packages 目录的布局就只看 apps/electron/src */
  }
  const newerSources = sourceRoots.flatMap((root) =>
    existsSync(root) ? findSourcesNewerThan(root, artifactMs) : [],
  )
  for (const buildInput of ['apps/electron/vite.config.ts', 'apps/electron/package.json']) {
    const path = join(worktree, ...buildInput.split('/'))
    try {
      if (statSync(path).mtimeMs > artifactMs) newerSources.push(path)
    } catch {
      /* 不存在的不参与判定 */
    }
    if (newerSources.length >= 50) break
  }
  return { fresh: newerSources.length === 0, artifact, newerSources }
}

/** worker 产物链接检查：存在，且 realpath 不逃出本候选树（先解析真实路径再比较）。 */
export function inspectWorkerLink(
  worktree: string,
  workerPackage: string,
): { ok: boolean; expected: string; reason?: string } {
  const expected = join(worktree, 'packages', workerPackage, 'dist', 'worker.cjs')
  if (!existsSync(expected)) {
    return { ok: false, expected, reason: `产物缺失：${expected}` }
  }
  const real = realpathSync(expected)
  let base = worktree
  try {
    base = realpathSync(worktree)
  } catch {
    /* 目录不在了由上游 blocked */
  }
  if (!isInsideDir(base, real)) {
    return { ok: false, expected, reason: `产物 realpath 外指本树之外：${real}` }
  }
  return { ok: true, expected }
}

export interface PortOccupant {
  pid: string
  process?: string
  cwd?: string
}

/** lsof 只读查询端口占用者；不 kill、不发信号。 */
export function inspectPort(port: number, runner: SyncRunner = defaultRunner): {
  occupied: boolean
  error?: string
  occupant?: PortOccupant
} {
  const listed = runner(['lsof', '-iTCP:' + port, '-sTCP:LISTEN', '-Fp'], process.cwd())
  if (listed.exitCode === null) {
    return { occupied: true, error: 'lsof 不可用，无法确认端口空闲' }
  }
  const pidMatches = [...listed.stdout.matchAll(/^p(\d+)$/gm)].map((m) => m[1])
  if (pidMatches.length === 0) return { occupied: false }
  const pid = pidMatches[0]
  const cwdRes = runner(['lsof', '-a', '-p', pid, '-d', 'cwd', '-Fn'], process.cwd())
  const cwd = cwdRes.stdout.match(/^n(.+)$/m)?.[1]
  const commRes = runner(['ps', '-p', pid, '-o', 'comm='], process.cwd())
  const comm = commRes.stdout.trim()
  return { occupied: true, occupant: { pid, cwd, process: comm || undefined } }
}

/**
 * 第 6 项（POO-544）：open-external 拦截接线静态检查。读候选树 launch.ts 源码，七处
 * 缺一不可：WRAPPER_SOURCE 内的主进程 shell.openExternal 拦截（钉真挂钩语句
 * `electron.shell.openExternal = function`，注释字面量不算）、poo544:record-open-external
 * IPC 录制接线（preload 侧上报通道）、registerPreloadScript 注册接线（guard-preload 注入
 * preload 世界——CLIENT_OPEN_EXTERNAL 能力处理器跑在 preload 进程，只 patch 主进程够不着）；
 * 「剔掉 WRAPPER_SOURCE 正文后」再查的 open_external_log 接线行与 guard-preload.cjs
 * 生成（WRAPPER_SOURCE 自己就含这些标记串，不剔掉则接线检查形同虚设）；以及
 * GUARD_PRELOAD_SOURCE 模板在且带 ipcRenderer.send / poo544 通道关键标记（防被清空的树
 * 过闸后注册出无效 preload）。任一缺失 = blocked（旧候选树不起跑，起跑会把登录确认页
 * 真开进用户日常浏览器）；文件不可读同样 blocked（fail-closed）。
 */
export function inspectOpenExternalGuard(worktree: string): { ok: boolean; missing: string[] } {
  const launchTs = join(worktree, 'apps', 'electron', 'e2e', 'live-admin', 'launch.ts')
  let source: string
  try {
    source = readFileSync(launchTs, 'utf8')
  } catch {
    return { ok: false, missing: [`launch.ts 不可读：${launchTs}`] }
  }
  const missing: string[] = []
  const wrapperMatch = /const WRAPPER_SOURCE = String\.raw`([\s\S]*?)`/.exec(source)
  if (!wrapperMatch) {
    missing.push('launch.ts 缺 WRAPPER_SOURCE 定义')
  } else {
    if (!wrapperMatch[1].includes('electron.shell.openExternal = function')) missing.push('WRAPPER_SOURCE 缺主进程 shell.openExternal 拦截（electron.shell.openExternal = function）')
    if (!wrapperMatch[1].includes('poo544:record-open-external')) missing.push('WRAPPER_SOURCE 缺 poo544:record-open-external IPC 录制接线')
    if (!wrapperMatch[1].includes('registerPreloadScript')) missing.push('WRAPPER_SOURCE 缺 registerPreloadScript（guard-preload 注入）接线')
  }
  const withoutWrapper = wrapperMatch ? source.replace(wrapperMatch[0], '') : source
  if (!withoutWrapper.includes('open_external_log: join(runDir,')) missing.push('launch.ts 缺 wrapper config 的 open_external_log 接线')
  // 接线形态钉到 join(runDir, 'guard-preload.cjs')（config 值 + writePrivate 落盘两处共用），
  // 不被 verifyAfterLaunch 失败提示等其他 'guard-preload' 字面量糊弄。
  if (!withoutWrapper.includes("join(runDir, 'guard-preload.cjs')")) missing.push('launch.ts 缺 guard-preload.cjs 生成与接线')
  // GUARD_PRELOAD_SOURCE（preload 侧拦截脚本模板）也要在且带关键标记——防被清空的树
  // （wrapper 完好、preload 模板被删/掏空）过闸后注册出无效 preload。
  const guardSourceMatch = /const GUARD_PRELOAD_SOURCE = String\.raw`([\s\S]*?)`/.exec(source)
  if (!guardSourceMatch) {
    missing.push('launch.ts 缺 GUARD_PRELOAD_SOURCE 定义')
  } else {
    if (!guardSourceMatch[1].includes('ipcRenderer.send')) missing.push('GUARD_PRELOAD_SOURCE 缺 ipcRenderer.send 上报标记')
    if (!guardSourceMatch[1].includes('poo544:record-open-external')) missing.push('GUARD_PRELOAD_SOURCE 缺 poo544:record-open-external 通道标记')
  }
  return { ok: missing.length === 0, missing }
}

// ---------------------------------------------------------------------------
// 第 7 项：连接器身份夹具保活（POO-546；本项永远不阻塞）
// ---------------------------------------------------------------------------

// CONNECTOR_IDENTITIES_DIR_ENV 与 resolveConnectorIdentitiesDir 在文件头 import 处
// 从 apps/electron/e2e/live-admin/connector-identity-paths.ts 再导出（审查 P3-4：
// 与 launch 侧同一份规则，不再两处各写一份）。

export interface ConnectorIdentityDir {
  platform: string
  dir: string
}

/**
 * 身份目录识别：<根>/<平台>/config/connectors/<平台>-home/<作用域>/，且其下有
 * .lark-cli 或 Library/Application Support/lark-cli。找不出按没有身份处理。
 */
export function findConnectorIdentityDirs(identitiesRoot: string): ConnectorIdentityDir[] {
  const out: ConnectorIdentityDir[] = []
  let platforms: string[] = []
  try {
    platforms = readdirSync(identitiesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return out
  }
  for (const platform of platforms) {
    const homeDir = join(identitiesRoot, platform, 'config', 'connectors', `${platform}-home`)
    let scopes: string[] = []
    try {
      scopes = readdirSync(homeDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch {
      continue
    }
    for (const scope of scopes) {
      const dir = join(homeDir, scope)
      if (
        existsSync(join(dir, '.lark-cli')) ||
        existsSync(join(dir, 'Library', 'Application Support', 'lark-cli'))
      ) {
        out.push({ platform, dir })
      }
    }
  }
  return out
}

export interface CliRunResult {
  exitCode: number | null
  stdout: string
  stderrTail: string
}

/**
 * lark-cli 命令跑器：env 由检查项构造（HOME/XDG_CONFIG_HOME 指到身份目录）；
 * timeoutMs 区分状态查询（30s）与保活调用（60s）。单测注入假 CLI（脚本 + 状态文件）。
 */
export type CliRunner = (cmd: string[], env: Record<string, string>, timeoutMs: number) => CliRunResult

export const defaultCliRunner: CliRunner = (cmd, env, timeoutMs) => {
  const res = spawnSync(cmd[0], cmd.slice(1), { env, encoding: 'utf8', timeout: timeoutMs })
  if (res.error) return { exitCode: null, stdout: '', stderrTail: String(res.error) }
  return {
    exitCode: res.status,
    stdout: res.stdout ?? '',
    stderrTail: (res.stderr ?? '').trim().split('\n').slice(-8).join('\n'),
  }
}

/**
 * 随包 lark-cli 解析（审查 P2-1）：只认随包——`connectorCliPathFor`（与产品驱动
 * 同一条规则：POLO_AI_RESOURCES_BASE，缺省 <候选树>/apps/electron，再拼
 * resources/bin/<platform>-<arch>/lark-cli，Windows 为 lark-cli.exe）。不再回落 PATH：
 * 真机实证 PATH 上的 1.0.98 读不动 1.0.101 建的凭据，会把有效身份报成失效，把人
 * 引向最贵的重新扫码。
 */
function resolveLarkCli(worktree: string): { path: string; installed: boolean } {
  const path = connectorCliPathFor(worktree)
  return { path, installed: existsSync(path) }
}

/** `lark-cli auth status --json` stdout 里 identities.user 的原始形状（先校验再输出）。 */
interface RawLarkUserIdentity {
  status?: unknown
  available?: unknown
  tokenStatus?: unknown
  expiresAt?: unknown
  refreshExpiresAt?: unknown
}

/**
 * 输出卫生（审查 P2-2）校验后的安全视图：detail 与 notes 只允许出现这里的值——
 * tokenStatus 白名单（valid / needs_refresh，其余一律 unknown），时间字段经
 * Date.parse 校验后 toISOString（非法/缺失不带字段）。任意文本进不了输出。
 */
interface SanitizedUserIdentity {
  tokenStatus: 'valid' | 'needs_refresh' | 'unknown'
  /** 工具报的 identities.user.status 原始类别；'missing' 是旧版 CLI 读不懂新版凭据的信号 */
  reportedStatus: string | null
  expiresAt?: string
  refreshExpiresAt?: string
}

function sanitizeIso(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

function sanitizeUserIdentity(raw: RawLarkUserIdentity | null | undefined): SanitizedUserIdentity | null {
  if (!raw || typeof raw !== 'object') return null
  const tokenStatus = raw.tokenStatus === 'valid' || raw.tokenStatus === 'needs_refresh' ? raw.tokenStatus : 'unknown'
  return {
    tokenStatus,
    reportedStatus: typeof raw.status === 'string' ? raw.status : null,
    expiresAt: sanitizeIso(raw.expiresAt),
    refreshExpiresAt: sanitizeIso(raw.refreshExpiresAt),
  }
}

/** 身份目录专用的 CLI 环境：HOME 与 XDG_CONFIG_HOME 都指到身份目录。 */
function identityEnv(identityDir: string): Record<string, string> {
  return { ...process.env, HOME: identityDir, XDG_CONFIG_HOME: join(identityDir, '.config') } as Record<string, string>
}

const AUTH_STATUS_TIMEOUT_MS = 30_000
const KEEPALIVE_TIMEOUT_MS = 60_000
const VERSION_TIMEOUT_MS = 10_000

/** 状态查询的一次读取结果（审查 P1-2：按原因分流，不再全折成「已失效」）。 */
type StatusRead =
  | { kind: 'ok'; user: SanitizedUserIdentity | null } // user=null：stdout 是 JSON 但缺 identities.user
  | { kind: 'no-answer' } // 退出码为 null：超时或无法执行
  | { kind: 'nonzero-exit'; exitCode: number }
  | { kind: 'unparseable' } // stdout 为空或 JSON 解析失败

/**
 * 查一次 user 身份状态。传输层失败按原因分流返回（超时/退出码/解析失败），
 * 解析成功则先过 F4 校验（白名单 + 时间规范化）再往下走——CLI 原文不出这个函数。
 */
function readUserIdentityStatus(cliPath: string, identityDir: string, cliRunner: CliRunner): StatusRead {
  const run = cliRunner([cliPath, 'auth', 'status', '--json'], identityEnv(identityDir), AUTH_STATUS_TIMEOUT_MS)
  if (run.exitCode === null) return { kind: 'no-answer' }
  if (run.exitCode !== 0) return { kind: 'nonzero-exit', exitCode: run.exitCode }
  try {
    const parsed = JSON.parse(run.stdout) as { identities?: { user?: RawLarkUserIdentity } }
    return { kind: 'ok', user: sanitizeUserIdentity(parsed.identities?.user ?? null) }
  } catch {
    return { kind: 'unparseable' }
  }
}

/** 只放行形如 `1.0.101` 的版本串（审查 P1-2/G1）：真实工具输出是 `lark-cli version 1.0.101`，
 * 所以取首行里第一个匹配片段；其余一律不带，任意文本进不了输出。 */
const CLI_VERSION_PATTERN = /\d+\.\d+\.\d+/

/** 探一次工具版本号（只在「工具读不出身份」时用于诊断）；首行取不到版本片段就按 unknown，不编造。 */
function probeCliVersion(cliPath: string, cliRunner: CliRunner): string | null {
  const run = cliRunner([cliPath, '--version'], { ...process.env } as Record<string, string>, VERSION_TIMEOUT_MS)
  if (run.exitCode !== 0) return null
  const firstLine = run.stdout.trim().split('\n')[0]?.trim() ?? ''
  return firstLine.match(CLI_VERSION_PATTERN)?.[0] ?? null
}

/**
 * 读 scripts/lark-cli-runtime-lock.json 里的锁定版本（审查 G2）：与当前工具版本不同时，
 * 「读不出身份」文案点名版本不一致。读不到文件、字段缺失或不是裸版本串形态都按 unknown。
 */
function readLockedLarkCliVersion(worktree: string): string | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(worktree, 'scripts', 'lark-cli-runtime-lock.json'), 'utf8'),
    ) as { version?: unknown }
    const version = typeof parsed.version === 'string' ? parsed.version : ''
    return /^\d+\.\d+\.\d+$/.test(version) ? version : null
  } catch {
    return null
  }
}

function isFuture(iso: string | undefined, now: Date): boolean {
  if (!iso) return false
  const time = new Date(iso).getTime()
  return Number.isFinite(time) && time > now.getTime()
}

/** 单个身份的判定结果。 */
type IdentityOutcome =
  | { kind: 'valid'; refreshExpiresAt?: string }
  | { kind: 'autofixed'; refreshExpiresAt?: string }
  | { kind: 'keepalive-failed'; reason: string } // 原因类别是固定文案，不含 CLI 原文
  | { kind: 'stale' }
  | { kind: 'unreadable'; reason: string } // 审查 P1-2 分流：固定文案（可含数字/白名单版本串）

/**
 * 对一个 feishu 身份目录做保活（POO-546；审查 P1-2/P1-1/P2-1/G2/G3 修订）：
 * valid 直接过（不联网）；needs_refresh 且刷新凭据未过期（或状态未知）→ 发一次
 * 显式 `--as user` 的只读搜索触发滚动刷新（60s 超时），之后**一律复检**（G3：搜索
 * 被拒——退出非 0 或信封 ok:false——不代表令牌没刷新，缺权限/限流都会留下假失败；
 * 复检变 valid 即 autofixed，调用结果只在复检仍失败时用来选原因文案）。读不出按
 * 原因分流（超时/退出码非 0/输出无法解析/工具读不出身份——身份目录本来就按有凭据库
 * 筛出，工具报 missing 或干脆没有 user 时成因并列：未完成授权、授权已被撤销、工具
 * 版本与建立夹具时不一致；锁定版本可读且与当前不同时点名版本不一致）。只有刷新凭据
 * 明确已过期才判 stale（重新授权处置）。全部永不阻塞。命令输出读完即丢——只进日志
 * 类别与数字，不进 detail。
 */
function keepaliveIdentity(
  cliPath: string,
  identityDir: string,
  cliRunner: CliRunner,
  now: Date,
  notes: string[],
  lockedVersion: string | null,
): IdentityOutcome {
  const read = readUserIdentityStatus(cliPath, identityDir, cliRunner)
  if (read.kind === 'no-answer') {
    notes.push('# status read: no exit code (timeout or unspawnable)')
    return { kind: 'unreadable', reason: '保活检查未完成（工具超时或无法执行）' }
  }
  if (read.kind === 'nonzero-exit') {
    notes.push(`# status read: exit ${read.exitCode}`)
    return { kind: 'unreadable', reason: `状态查询退出码 ${read.exitCode}` }
  }
  if (read.kind === 'unparseable') {
    notes.push('# status read: unparseable output')
    return { kind: 'unreadable', reason: '状态查询输出无法解析' }
  }
  const user = read.user
  if (!user || user.reportedStatus === 'missing') {
    // 工具报 missing / 干脆没报 user：成因并列三种（G2），版本只能证伪不能证实——
    // 锁定版本与当前工具不同才点名版本不一致，相同或读不到就不提版本这一条。
    const currentVersion = probeCliVersion(cliPath, cliRunner)
    notes.push(`# status read: identity unreadable by cli (version ${currentVersion ?? 'unknown'}, locked ${lockedVersion ?? 'unknown'})`)
    let reason = '工具读不出这份身份（未完成授权、授权已被撤销，或工具版本与建立夹具时不一致）'
    if (lockedVersion && currentVersion && lockedVersion !== currentVersion) {
      reason += `；版本不一致（当前 ${currentVersion}，锁定 ${lockedVersion}）`
    }
    return { kind: 'unreadable', reason }
  }
  if (user.tokenStatus === 'valid') {
    notes.push(`# token valid, refresh until ${user.refreshExpiresAt ?? '-'}`)
    return { kind: 'valid', refreshExpiresAt: user.refreshExpiresAt }
  }
  // 刷新凭据明确已过（isFuture 严格大于，「恰好等于现在」按过期）→ 保活救不回，
  // 直接判 stale；刷新凭据未过期或状态未知 → 由保活调用 + 复检裁决。
  const refreshKnownExpired = user.refreshExpiresAt !== undefined && !isFuture(user.refreshExpiresAt, now)
  if (user.tokenStatus === 'needs_refresh') {
    if (refreshKnownExpired) {
      notes.push(`# token needs_refresh, refresh expired at ${user.refreshExpiresAt}`)
      return { kind: 'stale' }
    }
    const query = `preflight-keepalive-${Math.random().toString(36).slice(2, 10)}`
    const run = cliRunner(
      [cliPath, 'drive', '+search', '--query', query, '--as', 'user', '--page-size', '1'],
      identityEnv(identityDir),
      KEEPALIVE_TIMEOUT_MS,
    )
    notes.push(`# keepalive call exit ${run.exitCode ?? 'unknown'}`)
    // G3：调用结果只用来在复检仍失败时选原因文案，不再据此提前返回——
    // 搜索被拒（退出非 0 / 信封 ok:false）不代表令牌没刷新。
    let callFailureReason: string | null = null
    if (run.exitCode !== 0) {
      callFailureReason = `保活调用退出码 ${run.exitCode}`
    } else {
      try {
        const envelope = JSON.parse(run.stdout) as { ok?: unknown }
        if (envelope !== null && typeof envelope === 'object' && envelope.ok === false) {
          notes.push('# keepalive envelope: ok=false')
          callFailureReason = '保活调用未成功（工具返回 ok:false）'
        }
      } catch {
        // stdout 不是 JSON 信封：只按复检裁决。
      }
    }
    const after = readUserIdentityStatus(cliPath, identityDir, cliRunner)
    if (after.kind === 'ok' && after.user?.tokenStatus === 'valid') {
      notes.push(`# refreshed, valid until ${after.user.expiresAt ?? '-'}, refresh until ${after.user.refreshExpiresAt ?? '-'}`)
      return { kind: 'autofixed', refreshExpiresAt: after.user.refreshExpiresAt }
    }
    notes.push('# recheck: still not valid')
    return { kind: 'keepalive-failed', reason: callFailureReason ?? '保活后令牌仍未刷新' }
  }
  if (refreshKnownExpired) {
    notes.push(`# token ${user.tokenStatus}, refresh expired at ${user.refreshExpiresAt}`)
    return { kind: 'stale' }
  }
  notes.push(`# token status unreadable (${user.tokenStatus})`)
  return { kind: 'unreadable', reason: '状态查询输出无法解析' }
}

export interface ConnectorIdentityInspectionInput {
  /** 注入夹具根（单测）；缺省按环境变量/默认路径解析 */
  identitiesDir?: string
  /** 候选树：随包 lark-cli 从这里解析；缺省按 cwd */
  worktree?: string
  /** 注入 CLI 路径；null=按找不到处理；缺省按随包候选路径存在性解析（审查 P2-1：不回落 PATH） */
  cliPath?: string | null
  /** 注入命令跑器（单测假 CLI）；缺省 spawnSync */
  cliRunner?: CliRunner
  /** 注入当前时间（单测定死「过期/未过期」边界） */
  now?: Date
  /** 注入锁定版本（单测）；缺省读 <worktree>/scripts/lark-cli-runtime-lock.json，读不到按 unknown（G2） */
  lockedLarkCliVersion?: string | null
}

export interface ConnectorIdentityInspection {
  status: PreflightStatus
  detail: string
  /** 日志明细（可含路径/退出码/时间/白名单版本串）；detail 只含平台、状态、ISO 时间与固定文案 */
  notes: string[]
}

/**
 * 第 7 项本体：连接器身份夹具保活（POO-546）。判定见文件头注释；输出卫生硬要求
 * （审查 P2-2）：tokenStatus 白名单、时间经 Date.parse 校验后 toISOString，detail
 * 只含平台、状态、ISO 时间、白名单版本串与固定文案，CLI 的 stdout/stderr 原文、
 * 令牌、搜索结果内容一律不透传（命令输出读完即丢）。
 */
export function inspectConnectorIdentity(input: ConnectorIdentityInspectionInput = {}): ConnectorIdentityInspection {
  const root = input.identitiesDir ? resolve(input.identitiesDir) : resolveConnectorIdentitiesDir()
  const notes: string[] = []
  if (!existsSync(root)) {
    return { status: 'pass', detail: '无连接器身份夹具，跳过保活', notes: [...notes, `# no identities dir: ${root}`] }
  }
  notes.push(`# identities dir: ${root}`)
  const identities = findConnectorIdentityDirs(root)
  if (identities.length === 0) {
    return { status: 'pass', detail: '连接器身份夹具里没有可识别的身份目录，跳过保活', notes }
  }
  const feishuIdentities = identities.filter((identity) => identity.platform === 'feishu')
  const unsupported = [...new Set(identities.filter((identity) => identity.platform !== 'feishu').map((identity) => identity.platform))].sort()
  const unsupportedNote = unsupported.length > 0 ? `；${unsupported.join('、')} 未支持保活` : ''
  notes.push(`# feishu identities: ${feishuIdentities.length}; unsupported: ${unsupported.join(',') || '-'}`)
  if (feishuIdentities.length === 0) {
    return { status: 'pass', detail: `无 feishu 身份目录，跳过保活${unsupportedNote}`, notes }
  }

  // 工具解析（审查 P2-1）：只认随包候选路径，不存在就 pass 并写明路径——绝不改用
  // PATH 上的版本（版本与建立夹具时不一致会读不懂凭据）。
  const cliCandidate = resolveLarkCli(input.worktree ?? process.cwd())
  const cliPath = input.cliPath === undefined ? (cliCandidate.installed ? cliCandidate.path : null) : input.cliPath
  if (!cliPath) {
    return {
      status: 'pass',
      detail: `随包 lark-cli 未安装（${cliCandidate.path}），本次未保活；不要改用 PATH 上的版本，版本不一致会读不懂夹具${unsupportedNote}`,
      notes: [...notes, `# lark-cli not installed at ${cliCandidate.path}`],
    }
  }
  notes.push(`# lark-cli: ${cliPath}`)

  const cliRunner = input.cliRunner ?? defaultCliRunner
  const now = input.now ?? new Date()
  const lockedVersion = input.lockedLarkCliVersion !== undefined
    ? input.lockedLarkCliVersion
    : readLockedLarkCliVersion(input.worktree ?? process.cwd())
  notes.push(`# lark-cli locked version: ${lockedVersion ?? 'unknown'}`)
  const outcomes = feishuIdentities.map((identity) => {
    notes.push(`# identity: ${identity.dir}`)
    return keepaliveIdentity(cliPath, identity.dir, cliRunner, now, notes, lockedVersion)
  })

  // detail：问题短语在前（「⚠️ 身份夹具已失效」「⚠️ 未能保活」「⚠️ 读不出/未完成」要在开头），健康短语在后。
  const problemParts: string[] = []
  const okParts: string[] = []
  let sawAutofixed = false
  let sawProblem = false
  for (const outcome of outcomes) {
    if (outcome.kind === 'valid') {
      okParts.push(`feishu 身份已连接，刷新凭据有效至 ${outcome.refreshExpiresAt ?? '(未知)'}`)
    } else if (outcome.kind === 'autofixed') {
      sawAutofixed = true
      okParts.push(`feishu 身份已自动保活，刷新凭据有效至 ${outcome.refreshExpiresAt ?? '(未知)'}`)
    } else if (outcome.kind === 'keepalive-failed') {
      sawProblem = true
      problemParts.push(`⚠️ 未能保活（${outcome.reason}）`)
    } else if (outcome.kind === 'unreadable') {
      // 审查 P1-2：读不出按原因分流，绝不误导成「已失效/重新授权」。
      sawProblem = true
      problemParts.push(`⚠️ ${outcome.reason}`)
    } else {
      sawProblem = true
      problemParts.push('⚠️ 身份夹具已失效：需要重新真实授权一次，再把验收实例 config/connectors/ 的账号记录与 feishu-home/<作用域> 采集成夹具')
    }
  }
  const status: PreflightStatus = sawProblem ? 'pass' : sawAutofixed ? 'autofixed' : 'pass'
  return {
    status,
    detail: [...problemParts, ...okParts].join('；') + unsupportedNote,
    notes,
  }
}

/**
 * POO-666 — 飞书全链旅程的预检第 7 项追加门（--require-feishu-fullchain 显式开启才跑）：
 * ①随包 lark-cli 在场且版本＝锁定版本；②授权窗登录态夹具②有效。任一不满足 → blocked。
 * 纯函数（单测钉）：reasons 是给人读的短句，blocked 只看结构化输入。
 */
export interface FeishuFullchainGateInput {
  /** 随包候选路径解析结果（null=未安装）。 */
  cliPath: string | null
  /** 实跑 --version 探到的版本（null=探不到）。 */
  cliVersion: string | null
  /** scripts/lark-cli-runtime-lock.json 的锁定版本（null=锁文件读不出）。 */
  lockedVersion: string | null
  partitionStatus: 'valid' | 'expired' | 'missing' | 'unknown'
}

export interface FeishuFullchainGateVerdict {
  blocked: boolean
  reasons: string[]
  /** 给 detail 的固定后缀（说明这个旗标需要什么）。 */
  requirement: string
}

export function evaluateFeishuFullchainGates(input: FeishuFullchainGateInput): FeishuFullchainGateVerdict {
  const reasons: string[] = []
  if (!input.cliPath) reasons.push('随包 lark-cli 未安装')
  else if (input.lockedVersion !== null && input.cliVersion !== input.lockedVersion) {
    reasons.push(`随包 lark-cli 版本不一致（实探 ${input.cliVersion ?? '探不到'} ≠ 锁定 ${input.lockedVersion}）`)
  }
  if (input.partitionStatus !== 'valid') {
    reasons.push(
      input.partitionStatus === 'missing'
        ? '授权窗登录态夹具②缺失（先登录一次采集）'
        : input.partitionStatus === 'expired'
          ? '授权窗登录态夹具②已过期（重新登录一次采集）'
          : '授权窗登录态夹具②读不出可判定登录态',
    )
  }
  const locked = input.lockedVersion ?? '1.0.101'
  return {
    blocked: reasons.length > 0,
    reasons,
    requirement: `飞书全链旅程新建路需要：随包 lark-cli ${locked}、授权窗登录态夹具有效`,
  }
}

// ---------------------------------------------------------------------------
// staging 只读查询（默认实现；单测一律注入 stub，不真连 staging）
// ---------------------------------------------------------------------------

/**
 * staging 只读查询的 fetch 超时：登录 + 连接查询共享一个 30s 死线，保证
 * 「检测本体 ≤1 分钟」的承诺（超时 fail-closed 进 note，不假 blocked 假绿）。
 * 测试可用 fetchTimeoutMs 注入更短超时。
 */
export const STAGING_FETCH_TIMEOUT_MS = 30_000

/** 第 4 项恒跑的账号探针只认旅程会用的两档（launch / browser-login-real 的 --account enterprise|personal）。 */
export const ACCEPTANCE_ACCOUNT_PROFILES = ['enterprise', 'personal'] as const
type AcceptanceAccountProfile = (typeof ACCEPTANCE_ACCOUNT_PROFILES)[number]
type AcceptanceAccount = { identifier: string; password: string }

/**
 * 读账号档案里探针会用的档。缺文件 / 权限不是 0600 / 不是合法 JSON → error（整项失败）；
 * 某一档缺失或字段不全只是不探它（档案文件里可以有别的档，如运营账号，预检不为它们登录）。
 */
function readAcceptanceAccounts():
  | { profiles: Partial<Record<AcceptanceAccountProfile, AcceptanceAccount>> }
  | { error: string } {
  const file =
    process.env.POLO_ACCEPTANCE_ACCOUNTS_FILE ?? join(homedir(), '.polo-acceptance', 'accounts.json')
  if (!existsSync(file)) return { error: `缺存档账号档案：${file}（SKILL.md §3）` }
  // 与 launch.ts 同规：账号文件必须 0600，放宽权限拒绝读取（凭据防泄露）。
  const mode = statSync(file).mode & 0o777
  if (mode !== 0o600) {
    return { error: `账号文件权限不是 0600：${file}（当前 ${(mode & 0o777).toString(8)}）——chmod 600 后重试` }
  }
  let parsed: { accounts?: Record<string, { identifier?: unknown; password?: unknown }> }
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // 解析器的原始错误会回显出错处的标识符原文，可能带着密码段——只报文件路径
    // 与「格式错误」，错误对象原文不落任何输出（与 launch.ts 同规）。
    return { error: `账号档案不是合法 JSON：${file}（格式错误，详情不回显）` }
  }
  const profiles: Partial<Record<AcceptanceAccountProfile, AcceptanceAccount>> = {}
  for (const name of ACCEPTANCE_ACCOUNT_PROFILES) {
    const entry = parsed.accounts?.[name]
    if (typeof entry?.identifier === 'string' && entry.identifier && typeof entry.password === 'string' && entry.password) {
      profiles[name] = { identifier: entry.identifier, password: entry.password }
    }
  }
  return { profiles }
}

/** 登录状态码的一句话归因（凭据永不进这里）。 */
export function describeLoginStatus(status: number): string {
  if (status === 401 || status === 403) return '账号、密码或账号状态不对（被停用 / 未开通）'
  if (status === 429) return '限流：等一分钟再跑'
  if (status >= 500) return 'staging 服务端错误：稍后重跑，持续则查 staging 部署'
  return '非预期状态'
}

/** 业务登录（x-client: polo-webui）：只发一次，不跟随重定向；响应体只取 accessToken。 */
async function stagingLogin(
  base: string,
  account: AcceptanceAccount,
  deadline: AbortSignal,
): Promise<{ status: number; accessToken: string | null }> {
  const loginRes = await fetch(base + 'api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client': 'polo-webui' },
    body: JSON.stringify({ identifier: account.identifier, password: account.password }),
    signal: deadline,
    // 307/308 会把含密码的请求体原样重发到重定向目标——拒绝跟随，fail-closed。
    redirect: 'error',
  })
  if (!loginRes.ok) return { status: loginRes.status, accessToken: null }
  const login = (await loginRes.json()) as { accessToken?: string }
  return { status: loginRes.status, accessToken: login.accessToken ?? null }
}

/**
 * --staging-base-url 生产主机拒绝（与 launch.ts validateAdminUrl 同规）：传入
 * 地址的主机名与仓库 config-defaults.json defaults.adminUrl 的主机名相同（不分
 * 大小写、去尾部点）就拒绝——生产地址永不作为验收目标。返回 null = 放行。
 */
export function validateStagingBaseUrl(baseUrl: string, worktree: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    return `--staging-base-url 不是合法地址：${baseUrl}`
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '--staging-base-url 只接受 http 与 https 地址'
  }
  const defaultsFile = join(worktree, 'apps', 'electron', 'resources', 'config-defaults.json')
  let productionHost = ''
  try {
    const defaults = JSON.parse(readFileSync(defaultsFile, 'utf8')) as { defaults?: { adminUrl?: string } }
    productionHost = new URL(defaults.defaults?.adminUrl ?? '').hostname
  } catch {
    return null // 读不到仓库默认配置就不比对（与 launch.ts 的 DEFAULTS_UNREADABLE 不同：这里只读检测，不拦运行）
  }
  const requestHost = parsed.hostname.replace(/\.+$/, '').toLowerCase()
  const prodHost = productionHost.replace(/\.+$/, '').toLowerCase()
  if (prodHost && requestHost === prodHost) {
    return `拒绝：--staging-base-url 的主机名 ${parsed.host} 与生产地址主机名相同——生产地址不作为验收目标，请用预发地址`
  }
  return null
}

/**
 * 只读验证 staging 的两件事（staging-admin-verification.md §2 第 7 步口径）：
 * ① 验收账号探针（恒跑，不传 --require-model 也跑）：档案里的 enterprise / personal 档
 *    各登录一次（x-client: polo-webui）——「验收账号登不上」在起跑前就红，并给归因；
 * ② 模型点亮（传了 --require-model 才跑）：以企业档的登录态 GET
 *    /api/llm-connections?productSpaceId=…，connections 里的模型 id 覆盖 --require-model 列表。
 * 绝不写任何配置。
 */
export const defaultStagingQuery: StagingQuery = async (input) => {
  const models = input.models
  const base = input.baseUrl.endsWith('/') ? input.baseUrl : input.baseUrl + '/'
  // 登录与连接查询共享一个死线：任一步超时即整段 fail-closed。
  const deadline = AbortSignal.timeout(input.fetchTimeoutMs ?? STAGING_FETCH_TIMEOUT_MS)
  try {
    // ① 账号探针：第一个登不上的档案即停，note 指名档案与归因。
    const accounts = readAcceptanceAccounts()
    if ('error' in accounts) {
      return { lit: [], missing: models, accounts: { ok: false, checked: [] }, note: accounts.error }
    }
    const probed = ACCEPTANCE_ACCOUNT_PROFILES.filter((name) => accounts.profiles[name])
    const checked: string[] = []
    let enterpriseAccessToken: string | null = null
    for (const name of probed) {
      const account = accounts.profiles[name]
      if (!account) continue
      const login = await stagingLogin(base, account, deadline)
      if (login.status !== 200) {
        return {
          lit: [],
          missing: models,
          accounts: { ok: false, checked },
          note: `验收账号 ${name} 登录失败：HTTP ${login.status}（${describeLoginStatus(login.status)}）`,
        }
      }
      checked.push(name)
      if (name === 'enterprise') enterpriseAccessToken = login.accessToken
    }
    if (probed.length === 0) {
      return {
        lit: [],
        missing: models,
        accounts: { ok: false, checked },
        note: '账号档案里没有 enterprise / personal 档（SKILL.md §3）',
      }
    }
    const accountsResult = { ok: true, checked }
    if (models.length === 0) return { lit: [], missing: [], accounts: accountsResult }
    if (!input.spaceId) {
      return { lit: [], missing: models, accounts: accountsResult, note: '缺 --space-id：空间成员验证需要 productSpaceId' }
    }
    // 模型点亮验证以企业档登录：200 但没有 accessToken，或档案里根本没有企业档。
    if (!enterpriseAccessToken) {
      return {
        lit: [],
        missing: models,
        accounts: accountsResult,
        note: accounts.profiles.enterprise
          ? 'staging 登录响应没有 accessToken'
          : '账号档案缺 enterprise 档 identifier/password（模型点亮验证以企业档登录）',
      }
    }

    // ② 模型点亮。
    const connRes = await fetch(
      `${base}api/llm-connections?productSpaceId=${encodeURIComponent(input.spaceId)}`,
      {
        headers: { authorization: `Bearer ${enterpriseAccessToken}`, 'x-client': 'polo-webui' },
        signal: deadline,
        redirect: 'error',
      },
    )
    if (!connRes.ok) {
      return { lit: [], missing: models, note: `llm-connections 查询失败：HTTP ${connRes.status}` }
    }
    const payload = (await connRes.json()) as {
      connections?: Array<{ models?: Array<string | { id?: string; model?: string; slug?: string }> }>
    }
    const available = new Set<string>()
    for (const connection of payload.connections ?? []) {
      for (const model of connection.models ?? []) {
        if (typeof model === 'string') available.add(model)
        else for (const key of [model.id, model.model, model.slug] as const) {
          if (typeof key === 'string') available.add(key)
        }
      }
    }
    const missing = models.filter((model) => !available.has(model))
    return { lit: models.filter((model) => available.has(model)), missing }
  } catch (error) {
    // 网络错误消息只含 URL/协议层信息；超时归超时说清，凭据永不进 note。
    const errName = error instanceof Error ? error.name : ''
    const timedOut = errName === 'TimeoutError' || errName === 'AbortError'
    return {
      lit: [],
      missing: models,
      note: timedOut
        ? `staging 只读查询超时（>${input.fetchTimeoutMs ?? STAGING_FETCH_TIMEOUT_MS}ms 死线）——按只读查询失败处理`
        : `staging 只读查询失败：${errName || String(error)}`,
    }
  }
}

// ---------------------------------------------------------------------------
// 编排
// ---------------------------------------------------------------------------

function logLine(log: string[], message: string): void {
  log.push(message)
}

function buildCommand(buildCmd: string): string[] {
  return ['/bin/bash', '-c', buildCmd]
}

export async function runPreflight(options: PreflightOptions): Promise<PreflightReport> {
  const runner = options.runner ?? defaultRunner
  const queryStaging = options.queryStaging ?? defaultStagingQuery
  const items: PreflightItem[] = []
  const log: string[] = []
  const now = options.now ?? Date.now
  const startedAt = new Date(now())
  let healMs = 0
  const timedHeal = <T>(action: () => T): T => {
    const start = now()
    try {
      return action()
    } finally {
      healMs += now() - start
    }
  }
  // 异步版：验收浏览器解析（可能下载安装，分钟级）同样不计入检测预算（POO-547 m2）。
  const timedHealAsync = async <T>(action: () => Promise<T>): Promise<T> => {
    const start = now()
    try {
      return await action()
    } finally {
      healMs += now() - start
    }
  }

  // ── 新增首项（POO-680 U1）：wow2-host 验收执行位判定 ─────────────────
  // 最先执行并 push：dir-realpath blocked 与第 8 项旋钮误设的提前 return 输出里都带
  // 本项。兜底（wow2 不可用/超载/重活/并发满/探针异常）一律 pass、不影响退出码；只有
  // FORCE=wow2 而任一探针不过或探针异常、FORCE 非法值、或测试旋钮误设才 blocked。
  const wow2StubEnvValue = process.env[WOW2_STUB_ENV]
  const wow2StubAcked = process.env[WOW2_STUB_ACK_ENV] === '1'
  const wow2Stubbed = Boolean(wow2StubEnvValue) && wow2StubAcked
  // y4 / 评审 P2-5：假探测的结果不能冒充真的——[STUB] 标记只认「旋钮真生效」（内置
  // 假探测真的产出了本项结果，见 resolveWow2HostVerdict 的 stubUsed），FORCE=local
  // 短路与注入探针优先都绕过了假探测，标签跟着结果走，不跟着旋钮走。
  let wow2StubUsed = false
  const stubSummaryPrefix = (browserStubbed: boolean): string =>
    [wow2StubUsed ? '[STUB:首项wow2-host]' : '', browserStubbed ? '[STUB:第8项]' : ''].filter(Boolean).join(' ')
  // 旋钮被设但缺确认变量：真实运行被误设/残留——fail-closed 判不通过并提前收口
  // （镜像第 8 项同款旋钮），绝不带病跑真探针。
  if (wow2StubEnvValue && !wow2StubAcked) {
    logLine(log, `# ${WOW2_STUB_ENV}=${wow2StubEnvValue} 被设但缺 ${WOW2_STUB_ACK_ENV}=1：真实运行不使用该旋钮，首项判不通过`)
    items.push({
      id: 'wow2-host',
      status: 'blocked',
      detail: `测试旋钮 ${WOW2_STUB_ENV} 被设为「${wow2StubEnvValue}」但缺确认变量 ${WOW2_STUB_ACK_ENV}=1——该旋钮只供测试配套使用，真实运行里出现说明环境被误设/残留；取消两个变量后重跑预检`,
    })
    return finish(items, log, options, startedAt, healMs, resolve(options.instanceRoot), resolve(options.worktree), stubSummaryPrefix(false), now)
  }
  const wow2Verdict = await resolveWow2HostVerdict(options.wow2Host, wow2Stubbed)
  wow2StubUsed = wow2Verdict.stubUsed === true
  if (wow2StubUsed) {
    const banner = `── [STUB] ${WOW2_STUB_ENV} + ${WOW2_STUB_ACK_ENV} 已覆盖首项（wow2-host）探测：仅首项的结果来自内置假探测，其余各项为真实检测（仅供测试驱动，正常使用不要设置）`
    console.log(banner)
    logLine(log, banner)
  }
  logLine(log, `# wow2-host: host=${wow2Verdict.host} blocked=${wow2Verdict.blocked === true} detail=${wow2Verdict.detail}`)
  items.push({
    id: 'wow2-host',
    status: wow2Verdict.blocked === true ? 'blocked' : 'pass',
    // 旋钮生效必须显性化（y4）：本项明细带 [STUB] 前缀，其余各项不受影响。
    detail: wow2StubUsed ? `[STUB] ${wow2Verdict.detail}` : wow2Verdict.detail,
  })

  // ── 第 1 项：目录真实路径（实例目录 + 工作树都过 realpath） ──────────
  let instanceRoot = resolve(options.instanceRoot)
  let worktree = resolve(options.worktree)
  const symlinked: string[] = []
  if (!existsSync(instanceRoot)) {
    items.push({
      id: 'dir-realpath',
      status: 'blocked',
      detail: `实例目录不存在：${instanceRoot}`,
    })
    return finish(items, log, options, startedAt, healMs, instanceRoot, worktree, stubSummaryPrefix(false), now)
  }
  if (!existsSync(worktree)) {
    items.push({
      id: 'dir-realpath',
      status: 'blocked',
      detail: `工作树不存在：${worktree}`,
    })
    return finish(items, log, options, startedAt, healMs, instanceRoot, worktree, stubSummaryPrefix(false), now)
  }
  const realInstance = realpathSync(instanceRoot)
  if (realInstance !== instanceRoot) {
    symlinked.push(`实例目录 ${instanceRoot} → ${realInstance}`)
    instanceRoot = realInstance
  }
  const realWorktree = realpathSync(worktree)
  if (realWorktree !== worktree) {
    symlinked.push(`工作树 ${worktree} → ${realWorktree}`)
    worktree = realWorktree
  }
  logLine(log, `# instance-root resolved: ${instanceRoot}`)
  logLine(log, `# worktree resolved: ${worktree}`)
  if (symlinked.length > 0) {
    items.push({
      id: 'dir-realpath',
      status: 'autofixed',
      detail: `输入落在软链，已改用真实路径继续：${symlinked.join('；')}（软链目录会被文件校验拒绝）`,
    })
  } else {
    items.push({
      id: 'dir-realpath',
      status: 'pass',
      detail: `实例目录与工作树均为真实路径：${instanceRoot}`,
    })
  }

  // ── 先执行 worker 包链接检查/自愈（bun install 必须先于构建，
  //    client-driving.md §1.3：native worker 包没链接时构建「成功」但跑的是
  //    别的旧产物）；报告条目按 SKILL §1 顺序在后面统一排。 ─────────────────
  const workerVerdicts = WORKER_PACKAGES.map((pkg) => ({
    pkg: pkg.id,
    ...inspectWorkerLink(worktree, pkg.id),
  }))
  const badWorkers = workerVerdicts.filter((verdict) => !verdict.ok)
  let workerLinkItem: PreflightItem
  if (badWorkers.length === 0) {
    workerLinkItem = {
      id: 'worker-link',
      status: 'pass',
      detail: `worker 产物存在且指向本候选树（${WORKER_PACKAGES.map((p) => p.id).join('、')}）`,
    }
  } else {
    logLine(log, `# worker links bad: ${badWorkers.map((b) => `${b.pkg}(${b.reason})`).join(', ')}`)
    const install = timedHeal(() => runner(['bun', 'install'], worktree))
    logLine(
      log,
      `[heal] bun install (cwd=${worktree}) → exit ${install.exitCode}${install.stderrTail ? `\n[heal] bun install stderr tail:\n${install.stderrTail}` : ''}`,
    )
    if (install.exitCode !== 0) {
      workerLinkItem = {
        id: 'worker-link',
        status: 'blocked',
        detail: `worker 产物链接损坏（${badWorkers.map((b) => b.pkg).join('、')}）且重建链接失败（bun install exit ${install.exitCode ?? 'unknown'}）`,
      }
    } else {
      let workerBlocked: PreflightItem | undefined
      // 装完依赖后仍缺失的产物补跑对应 worker 构建（链接好了才构建）。
      for (const pkg of WORKER_PACKAGES) {
        const verdict = inspectWorkerLink(worktree, pkg.id)
        if (!verdict.ok && verdict.reason?.startsWith('产物缺失')) {
          const buildResult = timedHeal(() => runner(buildCommand(pkg.buildCmd), worktree))
          logLine(
            log,
            `[heal] ${pkg.buildCmd} (cwd=${worktree}) → exit ${buildResult.exitCode}${buildResult.stderrTail ? `\n[heal] ${pkg.id} stderr tail:\n${buildResult.stderrTail}` : ''}`,
          )
          if (buildResult.exitCode !== 0) {
            workerBlocked = {
              id: 'worker-link',
              status: 'blocked',
              detail: `${pkg.id} 产物缺失且构建失败（exit ${buildResult.exitCode ?? 'unknown'}）`,
            }
            break
          }
        } else if (!verdict.ok) {
          workerBlocked = {
            id: 'worker-link',
            status: 'blocked',
            detail: `${pkg.id} ${verdict.reason}：重建链接后仍外指本树之外，拒绝跑别人的旧产物`,
          }
          break
        }
      }
      workerLinkItem = workerBlocked ?? {
        id: 'worker-link',
        status: 'autofixed',
        detail: `worker 产物链接损坏，已重建（bun install + worker 构建）并指向本候选树`,
      }
    }
  }

  // ── 第 2 项执行：构建产物一致 + 生产形态证明 ──────────────────────────
  // mtime 新鲜 ≠ 生产形态：dev 形态（electron-dev 把 main 与 E2E preload 写同
  // 一 dist、watch 产物比源新）对 mtime 比较是盲区，必须追加既有
  // assert-production-electron-output --require-output 作为生产形态证明。
  // 测试旋钮显性化：覆盖生效必须打横幅（同 POO_LANE_TEST_BIN 惯例）——旋钮
  // 静默生效会让人误以为跑的是真实生产形态断言（明细谎报已实证）。
  const shapeCmd = process.env[PRODUCTION_SHAPE_CMD_ENV]?.trim() || PRODUCTION_SHAPE_CMD
  if (process.env[PRODUCTION_SHAPE_CMD_ENV]?.trim()) {
    const banner = `── ${PRODUCTION_SHAPE_CMD_ENV} 已覆盖生产形态断言命令：${shapeCmd}（仅供测试驱动，正常使用不要设置）`
    console.log(banner)
    logLine(log, banner)
  }
  const runShapeCheck = (): SyncRunResult => runner(buildCommand(shapeCmd), worktree)
  const freshness = inspectBuildFreshness(worktree)
  const freshShape = freshness.fresh ? runShapeCheck() : null
  let buildItem: PreflightItem
  if (freshness.fresh && freshShape?.exitCode === 0) {
    buildItem = {
      id: 'build-freshness',
      status: 'pass',
      detail: `构建产物与源树一致且为生产形态（${shapeCmd} exit 0）：${freshness.artifact}`,
    }
  } else {
    const staleReasons: string[] = []
    if (!freshness.fresh) {
      staleReasons.push(
        freshness.newerSources.length > 0
          ? `产物落后源树（${freshness.newerSources.length} 个源文件比 ${freshness.artifact} 新）`
          : `产物缺失 ${freshness.artifact}`,
      )
    }
    if (freshShape) {
      logLine(log, `[check] ${shapeCmd} (cwd=${worktree}) → exit ${freshShape.exitCode}`)
      staleReasons.push(
        freshShape.exitCode === null
          ? '生产形态断言无法确认退出码'
          : `生产形态断言未通过（exit ${freshShape.exitCode}）——dev 形态产物不能作为 E2E 目标`,
      )
      if (freshShape.stderrTail) logLine(log, `[check] shape stderr tail:\n${freshShape.stderrTail}`)
    } else {
      logLine(
        log,
        freshness.newerSources.length > 0
          ? `# stale: ${freshness.newerSources.length} source file(s) newer than ${freshness.artifact}`
          : `# stale: artifact missing ${freshness.artifact}`,
      )
    }
    logLine(log, `# stale: ${staleReasons.join('；')}`)
    const buildCmd = options.buildCmd ?? DEFAULT_BUILD_CMD
    const result = timedHeal(() => runner(buildCommand(buildCmd), worktree))
    logLine(
      log,
      `[heal] ${buildCmd} (cwd=${worktree}) → exit ${result.exitCode}${result.stderrTail ? `\n[heal] build stderr tail:\n${result.stderrTail}` : ''}`,
    )
    if (result.exitCode === null) {
      buildItem = {
        id: 'build-freshness',
        status: 'blocked',
        detail: `产物陈旧/非生产形态且无法确认构建退出码（${buildCmd}）：拒绝假绿`,
      }
    } else if (result.exitCode !== 0) {
      buildItem = {
        id: 'build-freshness',
        status: 'blocked',
        detail: `重构建退出码 ${result.exitCode}（BUILD_EXIT 非 0 不被吞，拒绝跑旧产物假绿）`,
      }
    } else {
      // 重构建成功后复跑生产形态断言：证明重建出来的是生产形态而不是又一次 dev 产物。
      const recheck = runShapeCheck()
      logLine(log, `[verify] ${shapeCmd} (cwd=${worktree}) → exit ${recheck.exitCode}`)
      if (recheck.exitCode === null) {
        buildItem = {
          id: 'build-freshness',
          status: 'blocked',
          detail: `重构建成功（exit 0）但生产形态断言无法确认退出码——拒绝无证明的假绿`,
        }
      } else if (recheck.exitCode !== 0) {
        buildItem = {
          id: 'build-freshness',
          status: 'blocked',
          detail: `重构建成功（exit 0）但生产形态断言仍不通过（exit ${recheck.exitCode}）——产物不是生产形态（dev 构建？），不能作为 E2E 目标`,
        }
      } else {
        buildItem = {
          id: 'build-freshness',
          status: 'autofixed',
          detail: `产物落后源树/非生产形态，已在真实路径 ${worktree} 重构建成功（exit 0）且生产形态断言通过`,
        }
      }
    }
  }

  // 报告条目按 SKILL §1 顺序：dir-realpath → build-freshness → worker-link → …
  items.push(buildItem, workerLinkItem)

  // ── 第 4 项：staging 配置点亮（只读；缺 → blocked 并列出缺项） ────────
  // 账号探针恒跑（2026-12-28）：验收账号登不上是验收事故里最常见的一类，而它过去只在
  // 传了 --require-model 时才被间接查到——不传就整项空过，登不上要到实例起来点登录才发现。
  if (options.fakeAdmin) {
    items.push({
      id: 'staging-config',
      status: 'pass',
      detail: '假服务验收（--fake-admin）：不连 staging、不读账号档案，跳过本项',
    })
  } else {
    const stagingBaseUrl = options.stagingBaseUrl ?? DEFAULT_STAGING_BASE_URL
    // 生产主机拒绝（launch.ts validateAdminUrl 同规）：传生产地址根本不发起查询。
    const stagingRejection = validateStagingBaseUrl(stagingBaseUrl, worktree)
    if (stagingRejection) {
      logLine(log, `# staging query rejected: ${stagingRejection}`)
      items.push({
        id: 'staging-config',
        status: 'blocked',
        detail: `${stagingRejection}——本脚本对 staging 只读，对生产不发包`,
      })
    } else {
      const staging = await queryStaging({
        baseUrl: stagingBaseUrl,
        spaceId: options.spaceId,
        models: options.requireModels,
      })
      logLine(
        log,
        `# staging query: lit=[${staging.lit.join(',')}] missing=[${staging.missing.join(',')}] note=${staging.note ?? '-'}`,
      )
      const accounts = staging.accounts
      if (accounts && !accounts.ok) {
        items.push({
          id: 'staging-config',
          status: 'blocked',
          detail: `验收账号登不上：${staging.note ?? '未知原因'}——核对账号档案（权限 0600、档案的账号与密码）与 staging 账号状态后重跑；登录由工具自动完成，不要改用手填网页表单或另建账号绕过`,
        })
      } else if (options.requireModels.length === 0) {
        items.push({
          id: 'staging-config',
          status: 'pass',
          detail: accounts
            ? `验收账号可登录（${accounts.checked.join('、')}）；未指定 --require-model，跳过模型点亮检测`
            : 'staging 只读查询通过；未指定 --require-model，跳过模型点亮检测',
        })
      } else if (staging.missing.length === 0) {
        items.push({
          id: 'staging-config',
          status: 'pass',
          detail: `staging 配置已点亮：${staging.lit.join('、')}`,
        })
      } else {
        items.push({
          id: 'staging-config',
          status: 'blocked',
          detail: `staging 配置缺项：${staging.missing.join('、')}${staging.note ? `（${staging.note}）` : ''}——按绿单自主点亮后重跑预检；本脚本不写任何配置`,
        })
      }
    }
  }

  // ── 第 5 项：端口占用（被占 → blocked；绝不 kill） ───────────────────
  if (options.ports.length === 0) {
    items.push({
      id: 'port-free',
      status: 'pass',
      detail: '未指定 --port，跳过端口占用检测',
    })
  } else {
    const blockedPorts: string[] = []
    for (const port of options.ports) {
      const verdict = inspectPort(port, runner)
      logLine(
        log,
        `# port ${port}: ${verdict.error ? `error(${verdict.error})` : verdict.occupied ? `occupied by pid=${verdict.occupant?.pid}` : 'free'}`,
      )
      if (verdict.error) {
        blockedPorts.push(`${port}（${verdict.error}）`)
      } else if (verdict.occupied && verdict.occupant) {
        const who = [
          `pid=${verdict.occupant.pid}`,
          verdict.occupant.process ? `(${verdict.occupant.process})` : '',
          verdict.occupant.cwd ? `cwd=${verdict.occupant.cwd}` : '',
        ]
          .filter(Boolean)
          .join(' ')
        blockedPorts.push(`${port} 被占用：${who}`)
      } else if (verdict.occupied) {
        blockedPorts.push(`${port} 被占用（占用者信息读取失败）`)
      }
    }
    if (blockedPorts.length === 0) {
      items.push({
        id: 'port-free',
        status: 'pass',
        detail: `端口空闲：${options.ports.join('、')}`,
      })
    } else {
      items.push({
        id: 'port-free',
        status: 'blocked',
        detail: `${blockedPorts.join('；')}——报告占用者等人裁决，本脚本不 kill 任何进程`,
      })
    }
  }

  // ── 第 6 项：open-external 拦截接线（静态检查，POO-544） ───────────────
  const openExternalGuard = inspectOpenExternalGuard(worktree)
  logLine(log, `# open-external-guard: ${openExternalGuard.ok ? 'pass' : openExternalGuard.missing.join('; ')}`)
  items.push(
    openExternalGuard.ok
      ? {
          id: 'open-external-guard',
          status: 'pass',
          detail: '候选树 launch.ts 已内嵌 openExternal 录制不真开拦截与 open_external_log 接线（用户日常浏览器零新页）',
        }
      : {
          id: 'open-external-guard',
          status: 'blocked',
          detail: `候选树 launch.ts 缺 open-external 拦截接线（${openExternalGuard.missing.join('；')}）——旧候选树不起跑：会把登录确认页真开进用户日常浏览器`,
        },
  )

  // ── 第 7 项：连接器身份夹具保活（POO-546）+ 授权窗登录态夹具验活（POO-588）；永不阻塞 ──
  // 审查 P3-6：整项包兜底——任何意外抛错（夹具目录读不到、JSON 炸了等）都落成
  // pass + 固定文案，绝不让整次预检因第 7 项退出 2。错误只报类名，不带消息原文。
  let connectorIdentity: ConnectorIdentityInspection
  try {
    connectorIdentity = inspectConnectorIdentity({
      identitiesDir: options.connectorIdentitiesDir,
      worktree,
      cliPath: options.connectorCliPath,
      cliRunner: options.connectorCliRunner,
    })
  } catch (error) {
    const errName = error instanceof Error ? error.name : 'Unknown'
    connectorIdentity = {
      status: 'pass',
      detail: `保活检查未完成（内部错误：${errName}）`,
      notes: [`# connector-identity internal error: ${errName}`],
    }
  }
  for (const note of connectorIdentity.notes) logLine(log, note)
  // 授权窗登录态夹具（POO-588）追加在同一项里（预检项数保持不变；POO-680 起总九项＝首项执行位＋此八项）：只读验活、永不阻塞，
  // 状态不参与裁决——分区夹具任何状态都只改 detail，不把本项推离 pass/autofixed。
  let authPartitionDetail = ''
  let authPartitionStatus: 'valid' | 'expired' | 'missing' | 'unknown' = 'unknown'
  try {
    const authPartition = inspectFixtureAuthPartition({ identitiesDir: options.connectorIdentitiesDir })
    for (const note of authPartition.notes) logLine(log, note)
    authPartitionDetail = authPartition.detail
    authPartitionStatus = authPartition.status
  } catch (error) {
    const errName = error instanceof Error ? error.name : 'Unknown'
    logLine(log, `# auth-partition internal error: ${errName}`)
    authPartitionDetail = '授权窗登录态夹具检查未完成（内部错误）'
  }
  let itemDetail = authPartitionDetail ? `${connectorIdentity.detail}；${authPartitionDetail}` : connectorIdentity.detail
  let itemStatus: PreflightStatus = connectorIdentity.status
  // POO-666：只有显式 --require-feishu-fullchain 时，第 7 项才可为 blocked（其余调用方逐字不变）。
  if (options.requireFeishuFullchain === true) {
    const cliResolution = options.connectorCliPath === undefined ? resolveLarkCli(worktree) : { path: options.connectorCliPath ?? '', installed: options.connectorCliPath !== null }
    const cliPath = options.connectorCliPath === undefined ? (cliResolution.installed ? cliResolution.path : null) : options.connectorCliPath
    const cliVersion = cliPath ? probeCliVersion(cliPath, options.connectorCliRunner ?? defaultCliRunner) : null
    const lockedVersion = readLockedLarkCliVersion(worktree)
    const gate = evaluateFeishuFullchainGates({ cliPath, cliVersion, lockedVersion, partitionStatus: authPartitionStatus })
    logLine(log, `# require-feishu-fullchain: blocked=${gate.blocked} reasons=${gate.reasons.join('；') || '-'}`)
    if (gate.blocked) {
      itemStatus = 'blocked'
      itemDetail = `${itemDetail}；${gate.reasons.join('；')}——${gate.requirement}`
    }
  }
  items.push({
    id: 'connector-identity',
    status: itemStatus,
    detail: itemDetail,
  })

  // ── 第 8 项：验收浏览器 Chrome for Testing（解析/巡检/只报不动，POO-547） ──
  const stubEnvValue = process.env[ACCEPTANCE_BROWSER_STUB_ENV]
  const stubAcked = process.env[ACCEPTANCE_BROWSER_STUB_ACK_ENV] === '1'
  const stubbed = Boolean(stubEnvValue) && stubAcked
  // 旋钮被设但缺确认变量：真实运行被误设/残留——fail-closed 判不通过，绝不假绿。
  if (stubEnvValue && !stubAcked) {
    logLine(log, `# ${ACCEPTANCE_BROWSER_STUB_ENV}=${stubEnvValue} 被设但缺 ${ACCEPTANCE_BROWSER_STUB_ACK_ENV}=1：真实运行不使用该旋钮，第 8 项判不通过`)
    items.push({
      id: 'acceptance-browser',
      status: 'blocked',
      detail: `测试旋钮 ${ACCEPTANCE_BROWSER_STUB_ENV} 被设为「${stubEnvValue}」但缺确认变量 ${ACCEPTANCE_BROWSER_STUB_ACK_ENV}=1——该旋钮只供测试配套使用，真实运行里出现说明环境被误设/残留；取消两个变量后重跑预检`,
    })
    return finish(items, log, options, startedAt, healMs, instanceRoot, worktree, stubSummaryPrefix(false), now)
  }
  if (stubbed) {
    // 旋钮生效必须显性化（y4：措辞如实——只有第 8 项是假的）：stdout 醒目横幅 + 第 8 项
    // 明细带 [STUB] 前缀 + 汇总行带 [STUB:第8项] 标记。
    const banner = `── [STUB] ${ACCEPTANCE_BROWSER_STUB_ENV} + ${ACCEPTANCE_BROWSER_STUB_ACK_ENV} 已覆盖第 8 项探测：仅第 8 项（acceptance-browser）的结果来自内置假探测，其余各项为真实检测（仅供测试驱动，正常使用不要设置）`
    console.log(banner)
    logLine(log, banner)
  }
  const browserProbe: Required<AcceptanceBrowserProbe> = {
    ...(stubbed ? stubbedAcceptanceBrowserProbe : defaultAcceptanceBrowserProbe),
    ...(options.acceptanceBrowser ?? {}),
  }
  // 解析：缺则自动安装（安装时间不计入检测预算，与自愈同口径）；失败且无缓存 = blocked，
  // 报错文本自带手动安装命令。
  let resolveDetail: string | null = null
  let resolvedVersion: string | null = null
  let resolvedNote: string | undefined
  try {
    const resolved = await timedHealAsync(() => browserProbe.resolveBrowser())
    resolvedVersion = resolved.version
    resolvedNote = resolved.note
    logLine(log, `# acceptance-browser resolved: ${resolved.version} (${resolved.binary})${resolved.note ? ` note: ${resolved.note}` : ''}`)
  } catch (error) {
    resolveDetail = error instanceof Error ? error.message : String(error)
    logLine(log, `# acceptance-browser resolve failed: ${resolveDetail.replaceAll('\n', ' | ')}`)
  }
  // sweep：跑一次清遗留（只动带归属记录的浏览器），清掉几条写进报告；失败不阻断（只记）。
  let sweepPart = ''
  try {
    const sweep = await browserProbe.sweep()
    const closedOrphaned = sweep.closedOrphaned ?? 0
    const sweptCount = sweep.cleaned + sweep.closed + closedOrphaned
    const orphanedPart = closedOrphaned > 0 ? `、启动方已退出 ${closedOrphaned}` : ''
    sweepPart = sweptCount > 0 ? `；sweep 清理 ${sweptCount} 条遗留（已不在 ${sweep.cleaned}、陈旧关闭 ${sweep.closed}${orphanedPart}）` : '；sweep 无遗留'
    const pidReused = sweep.pidReused ?? 0
    const invalidRecords = sweep.invalid ?? 0
    if (pidReused > 0) sweepPart += `；sweep 另删 ${pidReused} 条身份核对不过的记录（进程未动）`
    if (invalidRecords > 0) sweepPart += `；${invalidRecords} 条非法归属记录未动`
    // kept 条目（宽限期内不动）列出 pid 与启动时间，非阻断，方便人看见还有什么在宽限。
    const keptList = (sweep.keptEntries ?? [])
      .map((entry) => `pid=${entry.pid}${entry.startedAt ? `（启动 ${entry.startedAt}）` : ''}`)
      .join('、')
    logLine(log, `# acceptance-browser sweep: cleaned=${sweep.cleaned} closed=${sweep.closed} closedOrphaned=${closedOrphaned} kept=${sweep.kept}${keptList ? `（${keptList}）` : ''} pidReused=${pidReused} invalid=${invalidRecords}`)
  } catch (error) {
    sweepPart = `；sweep 失败（${error instanceof Error ? error.message : String(error)}，遗留未清，非阻断）`
    logLine(log, `# acceptance-browser sweep failed: ${error instanceof Error ? error.name : String(error)}`)
  }
  // list-unmanaged：非阻断提醒（非入口启动的正式版 Chrome + 失联的入口浏览器），只报不动。
  let reminder = ''
  try {
    const { unmanaged, stranded } = await browserProbe.listUnmanaged()
    const notices: string[] = []
    if (unmanaged.length > 0) {
      notices.push(`发现 ${unmanaged.length} 个非入口启动的验收浏览器（pid：${unmanaged.map((entry) => entry.pid).join('、')}）——提醒，不关闭不阻断`)
    }
    if (stranded.length > 0) {
      notices.push(`发现 ${stranded.length} 个失联的入口浏览器（pid：${stranded.map((entry) => entry.pid).join('、')}）——提醒，不关闭不阻断`)
    }
    reminder = notices.length > 0 ? `；${notices.join('；')}` : '；无非入口启动的验收浏览器'
    logLine(
      log,
      `# acceptance-browser list-unmanaged: unmanaged ${unmanaged.map((entry) => `pid=${entry.pid}`).join(',') || '-'} / stranded ${stranded.map((entry) => `pid=${entry.pid}`).join(',') || '-'}`,
    )
  } catch (error) {
    reminder = `；list-unmanaged 失败（${error instanceof Error ? error.message : String(error)}，非阻断）`
    logLine(log, `# acceptance-browser list-unmanaged failed: ${error instanceof Error ? error.name : String(error)}`)
  }
  const notePart = resolvedNote ? `（${resolvedNote}）` : ''
  items.push(
    resolveDetail === null
      ? {
          id: 'acceptance-browser',
          status: 'pass',
          detail: `Chrome for Testing 就绪（版本 ${resolvedVersion}）${notePart}${sweepPart}${reminder}`,
        }
      : {
          id: 'acceptance-browser',
          status: 'blocked',
          detail: `验收浏览器不可用：${resolveDetail.split('\n')[0]}${sweepPart}${reminder}——手动安装命令见报错全文（日志），装好或设 POLO_ACCEPTANCE_CHROME 后重跑`,
        },
  )

  // y4：stub 生效时只有第 8 项明细带 [STUB] 前缀（其余各项是真实检测），汇总行带
  // [STUB:第8项] 标记——假探测的结果不能看起来像真的，也不能让人误以为全部是假的。
  if (stubbed) {
    const stubbedItem = items.find((item) => item.id === 'acceptance-browser')
    if (stubbedItem) stubbedItem.detail = `[STUB] ${stubbedItem.detail}`
  }
  return finish(items, log, options, startedAt, healMs, instanceRoot, worktree, stubSummaryPrefix(stubbed), now)
}

function finish(
  items: PreflightItem[],
  log: string[],
  options: PreflightOptions,
  startedAt: Date,
  healMs: number,
  instanceRoot: string,
  worktree: string,
  /** stub 探测生效时的汇总行前缀（如 '[STUB:第8项]'），让假结果无法冒充真实结果。 */
  summaryPrefix = '',
  /** 与 runPreflight 同源的时钟（毫秒时间戳），缺省 Date.now；finishedAt 必须和 startedAt 用同一时钟。 */
  now: () => number = Date.now,
): PreflightReport {
  const finishedAt = new Date(now())
  const blocked = items.filter((item) => item.status === 'blocked')
  const passed = items.filter((item) => item.status !== 'blocked').length
  const detectionMs = Math.max(0, finishedAt.getTime() - startedAt.getTime() - healMs)
  const logDir = resolve(options.logDir ?? join(process.cwd(), '.gate-cache'))
  const stamp = finishedAt.toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + String(finishedAt.getMilliseconds()).padStart(3, '0')

  // 日志目录/文件写失败不炸 finish：汇总行明示「日志未落盘」，逐项结果照常回传。
  let logPath: string
  try {
    mkdirSync(logDir, { recursive: true })
    logPath = join(logDir, `preflight-${stamp}.log`)
  } catch (error) {
    logPath = `(日志未落盘：log-dir 不可用 ${logDir}：${error instanceof Error ? error.name : String(error)})`
  }

  const gateSummary = formatGateSummary({
    verdict: blocked.length === 0 ? 'green' : 'red',
    counts: `${passed}/${items.length} 通过`,
    countsKey: '检查',
    failuresKey: 'blocked',
    failures: blocked.map((item) => item.id),
    logPath,
  })
  const summaryLine = summaryPrefix ? `${summaryPrefix} ${gateSummary}` : gateSummary

  const header = [
    '# polo e2e preflight (POO-494)',
    `# started: ${startedAt.toISOString()} finished: ${finishedAt.toISOString()}`,
    `# instance-root: ${options.instanceRoot} -> ${instanceRoot}`,
    `# worktree: ${options.worktree} -> ${worktree}`,
    `# require-model: ${options.requireModels.join(',') || '-'}  ports: ${options.ports.join(',') || '-'}`,
    `# shape-cmd: ${process.env[PRODUCTION_SHAPE_CMD_ENV]?.trim() || PRODUCTION_SHAPE_CMD}`,
    `# detection_ms: ${detectionMs} (heal_ms excluded from detection: ${healMs})`,
  ]
  if (detectionMs > 60_000) header.push(`# WARNING: detection took ${detectionMs}ms > 60s budget`)
  const logContent =
    header.join('\n') + '\n' + log.map((line) => line + '\n').join('') +
    items.map((item) => JSON.stringify(item) + '\n').join('') +
    summaryLine + '\n'
  if (!logPath.startsWith('(')) {
    try {
      writeFileSync(logPath, logContent, { mode: 0o600 })
    } catch (error) {
      logPath = `(日志未落盘：写入失败 ${error instanceof Error ? error.name : String(error)})`
    }
  }

  const finalSummary = summaryLine

  return {
    items,
    summaryLine: finalSummary,
    exitCode: blocked.length === 0 ? 0 : 2,
    logPath,
    effectiveInstanceRoot: instanceRoot,
    effectiveWorktree: worktree,
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      'instance-root': { type: 'string' },
      worktree: { type: 'string' },
      'require-model': { type: 'string', multiple: true },
      port: { type: 'string', multiple: true },
      'space-id': { type: 'string' },
      'build-cmd': { type: 'string' },
      'log-dir': { type: 'string' },
      'staging-base-url': { type: 'string' },
      'fake-admin': { type: 'boolean' },
      'require-feishu-fullchain': { type: 'boolean' },
    },
    strict: true,
  })
  if (!values['instance-root'] || !values.worktree) {
    console.error(
      '用法：bun scripts/e2e-preflight.ts --instance-root <路径> --worktree <路径> [--require-model <id>]… [--port <n>]… [--space-id <uuid>] [--fake-admin] [--require-feishu-fullchain]',
    )
    process.exit(2)
  }
  const ports = (values.port ?? []).map((raw) => Number.parseInt(raw, 10))
  if (ports.some((port) => !Number.isInteger(port) || port <= 0)) {
    console.error('--port 必须是正整数端口')
    process.exit(2)
  }
  // 预检自身异常的兜底：任何未预期抛错都按 fail-closed 输出四字段汇总并 exit 2，
  // 绝不静默退出（否则调用方把「没跑成」当「没跑」或当绿）。
  try {
    const report = await runPreflight({
      instanceRoot: values['instance-root'],
      worktree: values.worktree,
      requireModels: values['require-model'] ?? [],
      ports,
      spaceId: values['space-id'],
      buildCmd: values['build-cmd'],
      logDir: values['log-dir'],
      stagingBaseUrl: values['staging-base-url'],
      fakeAdmin: values['fake-admin'] ?? false,
      requireFeishuFullchain: values['require-feishu-fullchain'] ?? false,
    })
    for (const item of report.items) {
      console.log(JSON.stringify(item))
    }
    console.log(report.summaryLine)
    process.exit(report.exitCode)
  } catch (error) {
    const detail = `预检自身异常，未完成检查（fail-closed）：${error instanceof Error ? error.name : String(error)}`
    console.log(JSON.stringify({ id: 'preflight', status: 'blocked', detail }))
    console.log(
      formatGateSummary({
        verdict: 'red',
        counts: '0/1 通过',
        countsKey: '检查',
        failuresKey: 'blocked',
        failures: ['preflight'],
        logPath: '(日志未落盘：预检异常中断)',
      }),
    )
    process.exit(2)
  }
}

if (import.meta.main) {
  await main()
}
