// 一条命令起「连预发的隔离客户端」，以及收尾。
// 收编自（只读参考）：zaige-game-v21/e2e/client/lib/launch.ts 第 113-380 行、
// polo-dir/POO-134 scripts/electron-goal-e2e.ts 第 258-346 与 1646-1672 行、
// client-rehearsal.mjs 第 135-215、748-1003、1302-1375 行。
//
// 硬规则：生产地址永不作为验收目标（validateAdminUrl，任何进程启动之前）。
// 收尾只给命令行里带本实例标记路径（wrapper 路径）的进程发信号，绝不按进程名批量结束。

import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  CdpClient,
  attachMainWindow,
  evaluate,
  fetchBrowserWsUrl,
  redactSecrets,
  sleep,
  type CdpSession,
} from './cdp.ts'
import { startFakeAdmin, type FakeAdminHandle } from './fake-admin.ts'
// POO-546：连接器身份夹具播种（--seed-connectors；在实例目录重建后、拉起任何进程之前调用）。
import { applySeedConnectorIdentities, assertSeedableIdentities, type SeedPlan } from './connector-identity-fixture.ts'
// POO-588：授权窗登录态分区夹具（同一旗标播种、同一收尾时机回采）与 lark-cli 身份收尾回采。
import {
  AUTH_PARTITION_PLATFORMS,
  recaptureAuthPartition,
  resolveFixtureAuthPartitionDir,
  resolveInstanceAuthPartitionDir,
  seedAuthPartition,
  type RecaptureOutcome,
} from './connector-auth-partition.ts'
import { recaptureConnectors } from './connector-identity-recapture.ts'
// POO-546 审查修复（P3-4/P3-5）：夹具根解析走 connector-identity-paths.ts（与预检同一份规则），
// LiveAdminError 抽到独立模块、这里原样再导出保持既有导入方不变。
import { resolveConnectorIdentitiesDir } from './connector-identity-paths.ts'
import { LiveAdminError } from './live-admin-error.ts'
export { LiveAdminError } from './live-admin-error.ts'
// POO-432: 与产品侧 getViewerUrl() 共用同一份回环覆盖判定，避免两处规则漂移。
import { parseLoopbackViewerOverride } from '@polo-ai/shared/branding'

// ------------------------------------------------------------------ 类型

export interface LaunchOptions {
  adminUrl?: string
  fakeAdmin?: boolean
  accountProfile?: string
  /** --viewer-url：分享服务地址覆盖（仅回环 origin）；写入子进程环境 POLO_AI_VIEWER_URL。 */
  viewerUrl?: string
  instance?: number
  /** --instance-root：实例根目录；指定后实例目录是 `<root>/instance-<N>`（缺省仍在 tmpdir 下）。 */
  instanceRoot?: string
  repoRoot?: string
  evidenceDir?: string
  debugPort?: number
  /** --seed-connectors：启动前把连接器身份夹具播种进实例 config/connectors（POO-546）；缺夹具直接失败，不静默退化。 */
  seedConnectors?: boolean
}

export interface StopOptions {
  instance?: number
  /** 与 launch 同一个 --instance-root：stop 靠它推回同一实例目录（含 --purge 删除）。 */
  instanceRoot?: string
  repoRoot?: string
  evidenceDir?: string
  purge: boolean
}

export interface HandlerEntry { path: string; bundleId: string }

export interface HandlerSnapshot {
  supported: boolean
  schemes: Record<string, HandlerEntry | null>
}

/** wrapper-diag.json 的 open_external_guard 节（POO-544 guard 显形，缺字段按未就位处理）。 */
export interface OpenExternalGuardDiag {
  main_hooked?: boolean
  ipc_channel?: boolean
  preload_registered_sessions?: number
  ipc_channel_error?: string
  preload_register_error?: string
}

export interface SessionInfo {
  schema_version: 1
  instance: number
  repo_root: string
  head: string
  main_bundle_sha256: string
  admin_url: string
  admin_url_source: 'argument' | 'fake-admin'
  account_profile: string
  pid: number
  debug_port: number
  cdp_ws_url: string
  profile_dir: string
  marker: string
  user_data_dir: string
  fake_admin_pid: number | null
  handler_before: HandlerSnapshot
  other_instances_at_launch: number[]
  /**
   * 本次启动播种连接器夹具实际用的夹具根（--seed-connectors 才有值，否则 null）：
   * stop 回采优先读它——回采侧若按 stop 时刻的环境变量解析，可能与播种侧不同根，
   * 错根回采会把实例身份盖进（甚至盖掉）用户真实的夹具。
   */
  connector_identities_dir: string | null
  started_at: string
}

export interface LaunchEvidence {
  homedir_applied: boolean
  /** app.getPath('home') 是否等于实例 home（macOS 上不跟随 HOME，实测为 false，只记录不阻断）。 */
  app_home_applied: boolean
  admin_url_unchanged: boolean
  protocol_registrations_blocked: string[]
  runtime_discovery_in_profile: boolean
  protocol_handler_changed: boolean
  build_older_than_head: boolean
  /** 第 7 项通过时的 open_external_guard 快照（wrapper-diag 原样），随 launch-result 落证据可查。 */
  open_external_guard: OpenExternalGuardDiag
}

/** 分区播种的逐平台结果（POO-588；夹具分区缺失不阻塞，只记原因——D3 分级口径）。 */
export interface SeededAuthPartition {
  platform: string
  seeded: boolean
  /** 只含路径与原因短语；不抛错时这里说明为什么没播。 */
  detail: string
}

/**
 * 授权窗登录态分区的逐平台播种（POO-588，步骤 4.6；--seed-connectors 才走到这里）：
 * 在播种计划的支持平台里逐个尝试——夹具分区存在就整目录拷进实例；缺失记
 * `seeded:false` 与原因，绝不抛错（D3：分区夹具有「首次采集前必然不存在」的生命周期，
 * 硬错误会打断 POO-546 已验收的既有用法，缺夹具的路径正好是首次采集入口）。
 */
export function seedAuthPartitionsForPlan(instanceDir: string, plan: SeedPlan): SeededAuthPartition[] {
  const supported = (AUTH_PARTITION_PLATFORMS as readonly string[]).filter((platform) => plan.platforms.includes(platform))
  const out: SeededAuthPartition[] = []
  for (const platform of supported) {
    const fixturePartitionDir = resolveFixtureAuthPartitionDir(plan.identitiesDir, platform)
    if (!existsSync(fixturePartitionDir)) {
      out.push({ platform, seeded: false, detail: '授权窗登录态夹具不存在，先登录一次采集' })
      continue
    }
    seedAuthPartition({ instanceDir, fixtureDir: fixturePartitionDir })
    out.push({
      platform,
      seeded: true,
      detail: `已从 ${fixturePartitionDir} 播种进 ${resolveInstanceAuthPartitionDir(instanceDir)}`,
    })
  }
  return out
}

export interface LaunchResult {
  ok: true
  instance: number
  pid: number
  debug_port: number
  admin_url: string
  admin_url_source: 'argument' | 'fake-admin'
  account_profile: string
  profile_dir: string
  session_file: string
  cdp_ws_url: string
  handler_before: HandlerSnapshot
  other_instances_at_launch: number[]
  /** 本次播种进实例 config/connectors 的平台名（--seed-connectors 才非空；POO-546）。 */
  seeded_connectors: string[]
  /** 授权窗登录态分区的逐平台播种结果（--seed-connectors 才非空数组；POO-588）。 */
  seeded_auth_partitions: SeededAuthPartition[]
  evidence: LaunchEvidence
}

export interface StopResult {
  ok: true
  instance: number
  quit_via: string
  /** 是否存在会话文件：false 时下面两个基线字段无从比较，恒为 null。 */
  had_session: boolean
  protocol_handler_changed: boolean | null
  no_residual_process: boolean
  other_instances_still_running: number[] | null
  purged: boolean
  profile_dir: string
  /** open-external.jsonl 记录数（POO-544）：wrapper 把 openExternal 拦成录制不真开；缺文件按 0。 */
  open_external_count: number
  /** 连接器身份（lark-cli）收尾回采结果（POO-548/588；rmSync 之前、与是否 --purge 无关）。 */
  recaptured_connectors: RecaptureOutcome
  /** 授权窗登录态分区收尾回采结果（POO-588；同上）。 */
  recaptured_auth_partition: RecaptureOutcome
}

export interface FailureResult {
  ok: false
  code: string
  message: string
  hint?: string
  stderrTail?: string
}

export interface TerminateReceipt {
  quit_via: string
  signaled_pids: number[]
  descendants_cleaned: number[]
  no_residual_process: boolean
}

export interface AccountProfile {
  identifier: string
  password: string
}

// LiveAdminError 原样再导出（定义在 live-admin-error.ts，POO-546 审查修复 P3-5）。

// ------------------------------------------------------------------ 常量

const INSTANCE_DEFAULT = 907
const WAIT_TIMEOUT_MS = 60000
const LOG_PREFIX = '[live-admin]'

/** 本工具包装入口路径的固定尾段；marker 校验点（终止、登录）要求 marker 严格等于 `<实例目录>/run/launch-wrapper.cjs`，不用后缀判断。 */
export const MARKER_SUFFIX = '/run/launch-wrapper.cjs'

const SCHEMES = ['poloai', 'polo'] as const

/** 拦协议注册、拦 openExternal（录制不真开）、重定向 userData/sessionData/logs、自检后加载原样 main.cjs 的窄包装入口（Plan 固定内容）。 */
export const WRAPPER_SOURCE = String.raw`'use strict';
const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os');
const crypto = require('node:crypto'); const electron = require('electron');
const config = JSON.parse(fs.readFileSync(process.env.POLO_LIVE_ADMIN_WRAPPER_CONFIG, 'utf8'));
if (fs.realpathSync(__filename) !== fs.realpathSync(config.wrapper_self)) throw new Error('wrapper path binding differs');
const registrations = [];
const save = () => { try { fs.writeFileSync(config.registrations_file, JSON.stringify(registrations, null, 2), { mode: 0o600 }); } catch {} };
process.on('exit', save);
for (const method of ['setAsDefaultProtocolClient', 'removeAsDefaultProtocolClient']) {
  if (typeof electron.app[method] !== 'function') throw new Error('electron app protocol method missing: ' + method);
  electron.app[method] = function (...args) { registrations.push({ method, scheme: args[0], at: new Date().toISOString() }); save(); return false; };
}
const realShowOpenDialog = electron.dialog.showOpenDialog;
const answeredShowOpenDialog = async function (...args) {
  let answer = null;
  try { answer = JSON.parse(fs.readFileSync(config.dialog_answer_file, 'utf8')); } catch { answer = null; }
  const scripted = Boolean(answer && Array.isArray(answer.filePaths));
  try { fs.appendFileSync(config.dialog_calls_file, JSON.stringify({ at: new Date().toISOString(), scripted, properties: (args[1] && args[1].properties) || null }) + '\n', { mode: 0o600 }); } catch {}
  if (scripted) return { canceled: answer.filePaths.length === 0, filePaths: answer.filePaths };
  return realShowOpenDialog.apply(this, args);
};
let dialog_hooked = false;
try { electron.dialog.showOpenDialog = answeredShowOpenDialog; dialog_hooked = electron.dialog.showOpenDialog === answeredShowOpenDialog; } catch { dialog_hooked = false; }
// 原生确认框同类的脚本应答：<run>/message-box-answer.json 写 { response: <按钮下标>, checkboxChecked? }
// 即脚本应答，并把本次调用的标题/正文/按钮记入 message-box-calls.jsonl；没写答案走真实对话框。
// 主进程的「AI 处理中关页签」确认走 dialog.showMessageBox，原生弹窗 CDP 读不到也点不了。
// 答案一问一答：读到脚本答案后即删除答案文件，之后的对话框（如停止实例时的退出确认）不会被旧答案自动应答。
const realShowMessageBox = electron.dialog.showMessageBox;
const answeredShowMessageBox = async function (...args) {
  let answer = null;
  try { answer = JSON.parse(fs.readFileSync(config.message_box_answer_file, 'utf8')); } catch { answer = null; }
  const scripted = Boolean(answer && Number.isInteger(answer.response));
  const options = args.length > 1 ? args[1] : args[0];
  try { fs.appendFileSync(config.message_box_calls_file, JSON.stringify({ at: new Date().toISOString(), scripted, type: (options && options.type) || null, title: (options && options.title) || null, message: (options && options.message) || null, detail: (options && options.detail) || null, buttons: (options && options.buttons) || null, defaultId: (options && options.defaultId) ?? null, cancelId: (options && options.cancelId) ?? null }) + '\n', { mode: 0o600 }); } catch {}
  if (scripted) {
    try { fs.unlinkSync(config.message_box_answer_file); } catch {}
    return { response: answer.response, checkboxChecked: Boolean(answer.checkboxChecked) };
  }
  return realShowMessageBox.apply(this, args);
};
let message_box_hooked = false;
try { electron.dialog.showMessageBox = answeredShowMessageBox; message_box_hooked = electron.dialog.showMessageBox === answeredShowMessageBox; } catch { message_box_hooked = false; }
// POO-544 open-external guard：验收实例对系统浏览器的 openExternal 一律录制不真开——
// 主进程与 preload 两个世界的 shell 都要拦：登录卡「浏览器登录」的 CLIENT_OPEN_EXTERNAL
// 能力处理器跑在 preload 进程（apps/electron/src/preload/bootstrap.ts），主进程 patch
// 够不着另一份模块实例，preload 侧由 guard-preload.cjs（session.registerPreloadScript
// 注入）向主进程发 poo544:record-open-external，由这里的 ipcMain 落盘。两处共用一个
// 录制函数：{ts,url} 追加写 open-external.jsonl，写失败不炸客户端，永不真开。
// 显式失败路径：挂钩与注册结果全部显形进 wrapper-diag.json 的 open_external_guard 节
// （main_hooked / ipc_channel / preload_registered_sessions / 各 error 字段），每次尝试
// 都刷新——静默吞掉等于静默无 guard，真机会重演把确认页开进用户日常浏览器。
const guardDiag = { main_hooked: false, ipc_channel: false, preload_registered_sessions: 0, ipc_channel_error: '', preload_register_error: '' };
const recordOpenExternal = (url) => {
  try { fs.appendFileSync(config.open_external_log, JSON.stringify({ ts: new Date().toISOString(), url: String(url) }) + '\n', { mode: 0o600 }); } catch {}
};
if (typeof electron.shell.openExternal !== 'function') throw new Error('electron shell openExternal missing: open-external guard not installed');
electron.shell.openExternal = function poo544PatchedOpenExternal(...args) {
  recordOpenExternal(args[0]);
  return Promise.resolve();
};
guardDiag.main_hooked = electron.shell.openExternal.name === 'poo544PatchedOpenExternal';
try {
  electron.ipcMain.on('poo544:record-open-external', (event, url) => { recordOpenExternal(url); });
  guardDiag.ipc_channel = true;
} catch (error) {
  guardDiag.ipc_channel_error = String((error && error.message) || error);
}
// preload 拦截脚本按 session 注册（Electron registerPreloadScript，frame 上下文先于普通
// preload 执行）：session-created 逐个注册；defaultSession 在 ready 时显式补一次，防默认
// 会话不触发 session-created 或时序问题。unregister 先行保证幂等（重复注册会抛错）；
// 每次尝试的成功计数/失败原因都刷进 diag，由启动后的核对硬检查（launch.ts verifyAfterLaunch
// 第 7 项）裁决，不在 wrapper 里静默放过。
const registerGuardPreload = (session) => {
  try { session.unregisterPreloadScript('poo544-open-external-guard'); } catch {}
  try {
    // 可加载性校验（第 7 项盲区补）：注册前先读 guard 文件并 vm 编译——坏档/缺档在
    // 这里显形（preload_register_error）且不计入注册数，不会注册出一个加载即炸的 preload。
    const guardSource = fs.readFileSync(config.guard_preload_file, 'utf8');
    new (require('node:vm')).Script(guardSource, { filename: 'guard-preload.cjs' });
    session.registerPreloadScript({ id: 'poo544-open-external-guard', filePath: config.guard_preload_file, type: 'frame' });
    guardDiag.preload_registered_sessions += 1;
  } catch (error) {
    guardDiag.preload_register_error = String((error && error.message) || error);
  }
  saveDiag();
};
electron.app.on('session-created', (session) => { registerGuardPreload(session); });
electron.app.once('ready', () => {
  try { registerGuardPreload(electron.session.defaultSession); }
  catch (error) { guardDiag.preload_register_error = String((error && error.message) || error); saveDiag(); }
});
for (const dir of [config.user_data_dir, path.join(config.user_data_dir, 'session'), config.logs_dir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
electron.app.setPath('userData', config.user_data_dir);
electron.app.setPath('sessionData', path.join(config.user_data_dir, 'session'));
electron.app.setPath('logs', config.logs_dir);
// wrapper 时刻的快照值固化（909 竞态实证）：产品码起跑后会把 userData 追加 instance-N
// 后缀，guard 注册（session-created / ready 都在主代码之后异步发生）每次 saveDiag 都
// 整份重写 diag——若这里实时 getPath，晚写就把后缀值刷进快照，launch 核对读到即误报
// USERDATA_NOT_ISOLATED。快照只取一次，此后所有 saveDiag（含 guard 注册路径）只换
// open_external_guard 节，绝不再实时 getPath。
const baseDiag = { homedir: os.homedir(), app_home: electron.app.getPath('home'), user_data: electron.app.getPath('userData'), logs: electron.app.getPath('logs'), dialog_hooked, message_box_hooked };
const saveDiag = () => {
  try { fs.writeFileSync(config.diag_file, JSON.stringify({ ...baseDiag, open_external_guard: guardDiag }, null, 2), { mode: 0o600 }); } catch {}
};
saveDiag();
if (crypto.createHash('sha256').update(fs.readFileSync(config.main_bundle)).digest('hex') !== config.main_sha256) { electron.app.exit(1); throw new Error('main bundle drift'); }
require(config.main_bundle);
`

/**
 * preload 世界的 open-external 拦截脚本（POO-544）：登录卡「浏览器登录」的
 * CLIENT_OPEN_EXTERNAL 能力处理器跑在 preload 进程，主进程的 shell patch 够不着
 * 另一份模块实例；本脚本由 wrapper 经 session.registerPreloadScript 注入每个 session
 * （frame 上下文先于普通 preload 执行），把 preload 世界的 shell.openExternal 换成
 * 向主进程发 poo544:record-open-external、返回已兑现 Promise。preload 不许炸：全部
 * try/catch，shell 不存在时静默跳过。
 */
export const GUARD_PRELOAD_SOURCE = String.raw`'use strict';
try {
  const electron = require('electron');
  if (electron && electron.shell && typeof electron.shell.openExternal === 'function') {
    electron.shell.openExternal = function (...args) {
      try { electron.ipcRenderer.send('poo544:record-open-external', String(args[0])); } catch {}
      return Promise.resolve();
    };
  }
} catch { /* preload 拦不住也不能炸 */ }
`

/** macOS 协议处理器快照（LaunchServices 经 JXA；rehearsal 169-215 行收编）。 */
const JXA_HANDLER_SOURCE = String.raw`
ObjC.import('AppKit');
function run(argv) {
  var cmd = argv[0], target = argv[1] || '', only = argv[2] || '';
  var ws = $.NSWorkspace.sharedWorkspace;
  var schemes = only ? [only] : ['poloai', 'polo'];
  function resolve(s) {
    var u = ws.URLForApplicationToOpenURL($.NSURL.URLWithString(s + '://probe'));
    if (u.isNil()) return null;
    var bid = null;
    try { bid = ObjC.unwrap($.NSBundle.bundleWithURL(u).bundleIdentifier); } catch (e) { bid = null; }
    return { path: ObjC.unwrap(u.path), bundleId: bid };
  }
  var out = { schemes: {} };
  for (var i = 0; i < schemes.length; i++) out.schemes[schemes[i]] = resolve(schemes[i]);
  return JSON.stringify(out);
}`

// ------------------------------------------------------------------ 小工具

function info(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`)
}

function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function writePrivate(file: string, data: string): void {
  writeFileSync(file, data, { mode: 0o600 })
}

export function commandLineOf(pid: number): string {
  const result = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
  return (result.stdout ?? '').trim()
}

function psRows(): { pid: number; command: string }[] {
  const result = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  const rows: { pid: number; command: string }[] = []
  for (const line of (result.stdout ?? '').split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    rows.push({ pid: Number(match[1]), command: match[2] ?? '' })
  }
  return rows
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

/** Polo 客户端形态判定（主进程；Electron --type= 辅助进程不算）。 */
function isPoloClientCommand(command: string): boolean {
  return command.includes('/Polo AI.app/')
    || command.includes('apps/electron/dist/main.cjs')
    || command.includes('launch-wrapper.cjs')
    || /node_modules\/\.bin\/electron(\s|$)/.test(command)
    || /node_modules\/electron\/dist\/Electron\.app\/Contents\/MacOS\/Electron(\s|$)/.test(command)
}

/**
 * 收尾候选的客户端形态判定（与 terminateLaunched 的 markerRows 同一条过滤）：命令行含
 * electron 二进制/应用字样、含 ` --remote-debugging-port=<数字>`（启动器固定参数
 * launch.ts:1010，electron cli.js 原样透传），且以本实例标记路径结尾。两种真实客户端形态
 * 都满足；命令行恰好含标记路径的其他进程（如以其为参数打开的编辑器）、带 MacOS/Electron
 * 字样但不带调试端口参数的进程，都不是候选。
 */
function isClientShapedCommand(command: string, marker: string): boolean {
  return (command.includes('Electron') || command.includes('electron') || command.includes('.bin/electron'))
    && / --remote-debugging-port=\d+/.test(command)
    && command.endsWith(marker)
}

/** 其他 Polo 客户端实例（只看不动）。排除本脚本自身的命令行与含 excludeSubstring 的命令行。 */
function otherPoloProcesses(excludeSubstring: string): { pid: number; command: string }[] {
  return psRows()
    .filter((r) => r.pid !== process.pid && !/\s--type=/.test(r.command))
    .filter((r) => isPoloClientCommand(r.command))
    // 本目录脚本的进程（bun …/live-admin/launch.ts …）不算实例；其他实例的 wrapper 路径要保留。
    .filter((r) => !/live-admin\/(launch|login|fake-admin|launch\.test)\.ts/.test(r.command))
    .filter((r) => !r.command.includes(excludeSubstring))
    .map((r) => ({ pid: r.pid, command: r.command.slice(0, 160) }))
}

/** 带本实例标记路径的进程（只认主进程）。启动判活也用它：会话文件可能还没写。 */
export function processesWithMarker(marker: string): { pid: number; command: string }[] {
  return psRows()
    .filter((r) => !/\s--type=/.test(r.command))
    .filter((r) => r.command.includes(marker))
}

/** 某进程的全体子孙（Electron 辅助进程是直接子进程，两层足够）。 */
function descendantPids(pid: number): number[] {
  const out: number[] = []
  const direct = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' })
  for (const line of (direct.stdout ?? '').split('\n')) {
    const child = Number(line.trim())
    if (!Number.isFinite(child) || child <= 0) continue
    out.push(child)
    const grand = spawnSync('pgrep', ['-P', String(child)], { encoding: 'utf8' })
    for (const g of (grand.stdout ?? '').split('\n')) {
      const gid = Number(g.trim())
      if (Number.isFinite(gid) && gid > 0) out.push(gid)
    }
  }
  return out
}

/** 目录树是否落在某个祖先目录之内（两边都先解析真实路径；解析不出按在内处理，宁拒勿放）。 */
function isInside(childPath: string, ancestorPath: string): boolean {
  const a = safeRealpath(ancestorPath)
  const c = safeRealpath(childPath)
  if (!a || !c) return true
  return c === a || c.startsWith(a.endsWith('/') ? a : `${a}/`)
}

/**
 * 真实路径解析：路径还不存在时，往上找第一个存在的祖先，解析后把整段剩余尾段拼回。
 * 只往上一层会让多级不存在的路径解析不出来，从而被 isInside 当作「不在内」放行。
 */
/** 真实路径解析（POO-587 打包入口的 DMG 卷判定也用）：软链与非存在尾段的处理见实现。 */
export function safeRealpath(path: string): string | null {
  const target = resolve(path)
  try { return resolve(realpathSync(target)) } catch { /* 路径还不存在：往上找锚点 */ }
  let rest = basename(target)
  let dir = resolve(target, '..')
  for (;;) {
    try { return join(resolve(realpathSync(dir)), rest) } catch { /* 祖先也不存在，继续往上 */ }
    const parent = resolve(dir, '..')
    if (parent === dir) return null // 到根也没有存在的祖先
    rest = join(basename(dir), rest)
    dir = parent
  }
}

/** 真实路径相等：两边先各取 safeRealpath（/var 与 /private/var 这类符号链接写法不算不同）；任一解析不出退回原样比较。 */
function sameRealPath(a: string, b: string): boolean {
  if (!a || !b) return false
  const realA = safeRealpath(a)
  const realB = safeRealpath(b)
  if (realA && realB) return realA === realB
  return a === b
}

/** 客户端标准错误末若干行（已脱敏）；文件读不到返回 undefined（调用方决定兜底值）。 */
export function stderrTail(stderrPath: string, lines = 20): string | undefined {
  try {
    const text = readFileSync(stderrPath, 'utf8')
    return redactSecrets(text.split('\n').slice(-lines).join('\n'))
  } catch { return undefined }
}

function gitHeadCommitTime(repoRoot: string): Date | null {
  const result = spawnSync('git', ['-C', repoRoot, 'log', '-1', '--format=%cI'], { encoding: 'utf8' })
  const text = (result.stdout ?? '').trim()
  if (!text) return null
  const date = new Date(text)
  return Number.isNaN(date.getTime()) ? null : date
}

// ------------------------------------------------------------------ 纯函数（launch.test.ts 覆盖）

/**
 * --instance-root 校验（参数错，退出码 2）：绝对路径不得是 /var、/tmp、/private 开头——
 * 原始拼写与真实路径（safeRealpath，软链祖先也算）两边都查。macOS 上 /var → /private/var
 * 是软链，而产品侧 validateFilePath 的允许根用原始拼写比对真实路径（POO-304 口径），
 * 软链祖先下的实例 HOME 会被一律判「允许范围外」，POO-330 的按位置附件流程无法激活；
 * 实例根必须指到真实目录（如 /Users/<你>/polo-acceptance-907）。目录不存在不在这里拒：
 * 启动时才创建（mode 0700）。
 */
export function validateInstanceRoot(root: string | undefined): string | undefined {
  const raw = root?.trim()
  if (!raw) return undefined
  const resolved = resolve(raw)
  const real = safeRealpath(resolved)
  for (const candidate of [resolved, real ?? '']) {
    if (/^\/(var|tmp|private)(\/|$)/.test(candidate)) {
      throw new LiveAdminError(
        'INSTANCE_ROOT_UNSAFE',
        `--instance-root 不能指向 /var、/tmp、/private 开头的路径：${resolved}${real && real !== resolved ? `（真实路径 ${real}）` : ''}`,
        2,
        'macOS 上这些目录带软链祖先（/var → /private/var），产品侧 validateFilePath 按真实路径比对允许根，会把实例目录下的文件一律判为允许范围外；请指到真实目录，例如 /Users/<你>/polo-acceptance-907。',
      )
    }
  }
  return resolved
}

/**
 * --viewer-url 校验（POO-432，参数错退出码 2）：只接受回环 origin——
 * http://127.0.0.1:<端口>、http://localhost:<端口> 或 http://[::1]:<端口>，
 * 必带显式端口，不带路径/查询/锚点。判定本体抽在产品侧共用的
 * parseLoopbackViewerOverride（packages/shared/src/branding.ts），两边共用
 * 一份规则：客户端只在未打包且覆盖值是回环时才采用 POLO_AI_VIEWER_URL，
 * 非回环地址写进环境也会被静默忽略，所以启动器直接拒绝，验收不会误以为
 * 覆盖生效。
 */
export function validateViewerUrl(value: string | undefined): string | undefined {
  const raw = value?.trim()
  if (!raw) return undefined
  const parsed = parseLoopbackViewerOverride(raw)
  if (parsed === null) {
    let isMalformed = false
    try {
      new URL(raw)
    } catch {
      isMalformed = true
    }
    if (isMalformed) throw new LiveAdminError('USAGE_ERROR', `--viewer-url 不是合法地址：${raw}`, 2)
    throw new LiveAdminError(
      'USAGE_ERROR',
      `--viewer-url 只接受回环 origin（http://127.0.0.1:<端口>、http://localhost:<端口>、http://[::1]:<端口>），收到：${raw}`,
      2,
      '产品侧只对未打包 + 回环覆盖生效；验收分享撤销请先起本机 stub（apps/electron/e2e/share-revoke-dlink/local-stub.ts）。',
    )
  }
  return parsed
}

/**
 * 实例目录：--instance-root 指定时为 <root>/instance-<N>；否则
 * <POLO_LIVE_ADMIN_BASE 或 tmpdir()/polo-ai-e2e>/live-admin/<仓库根 sha256 前 8>/instance-<N>。
 */
export function resolveInstanceDir(repoRoot: string, instance: number, instanceRoot?: string): string {
  const root = instanceRoot?.trim()
  if (root) return join(resolve(root), `instance-${instance}`)
  const base = process.env.POLO_LIVE_ADMIN_BASE?.trim() || join(tmpdir(), 'polo-ai-e2e')
  const realRoot = safeRealpath(repoRoot) ?? repoRoot
  const tag = createHash('sha256').update(realRoot).digest('hex').slice(0, 8)
  return join(base, 'live-admin', tag, `instance-${instance}`)
}

/**
 * 子进程环境：先复制并删掉所有 POLO_AI_ / POO<数字>_ / E2E_ / ZAIGE_E2E_ 开头的键与
 * ELECTRON_RUN_AS_NODE、VITE_DEV_SERVER_URL、NODE_ENV，再设九个隔离键。
 */
export function buildChildEnv(input: Record<string, string | undefined>, instanceDir: string, instance: number): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    if (/^POLO_AI_/.test(key) || /^POO\d+_/.test(key) || /^E2E_/.test(key) || /^ZAIGE_E2E_/.test(key)) continue
    if (key === 'ELECTRON_RUN_AS_NODE' || key === 'VITE_DEV_SERVER_URL' || key === 'NODE_ENV') continue
    env[key] = value
  }
  env.POLO_AI_CONFIG_DIR = join(instanceDir, 'config')
  env.POLO_AI_SHARED_CREDENTIALS_DIR = join(instanceDir, 'credentials')
  env.POLO_AI_INSTANCE = String(instance)
  env.POLO_AI_RUNTIME_DISCOVERY_FILE = join(instanceDir, 'runtime', 'electron.json')
  env.HOME = join(instanceDir, 'home')
  env.POLO_AI_TERMINAL_HOME = join(instanceDir, 'home')
  env.POLO_AI_APP_NAME = `Polo AI Acceptance ${instance}`
  env.POLO_LIVE_ADMIN_WRAPPER_CONFIG = join(instanceDir, 'run', 'wrapper-config.json')
  env.ELECTRON_ENABLE_LOGGING = '1'
  return env
}

/** 从客户端标准错误里取 DevTools 端口；startOffset 之前的内容不看（按字节切，多字节字符不错位）。 */
export function extractDevToolsPort(stderr: Buffer, startOffset: number): number | null {
  const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr.subarray(startOffset).toString('utf8'))
  return match ? Number.parseInt(match[1] ?? '', 10) || null : null
}

/** 证据目录：--evidence-dir 优先，缺省取环境变量 POLO_ACCEPTANCE_EVIDENCE_DIR（与登录命令一致）。 */
export function pickEvidenceDir(
  explicit: string | undefined,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): string | null {
  const raw = (explicit ?? env.POLO_ACCEPTANCE_EVIDENCE_DIR ?? '').trim()
  return raw ? resolve(raw) : null
}

/**
 * open-external.jsonl 的一行（wrapper 把 shell.openExternal 拦成「录制不真开」时写入）。
 */
export interface OpenExternalRecord { ts: string; url: string }

/**
 * 解析实例 run/open-external.jsonl（POO-544 的唯一解析口径，journey 断言与 stop 计数
 * 都从这里出，坏行口径不可能分叉）：一行一条 {ts,url} 的 JSONL。缺文件返回空数组；
 * 空行、坏行、缺字段的行跳过。
 */
export function readOpenExternalRecords(path: string): OpenExternalRecord[] {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  const records: OpenExternalRecord[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as { ts?: unknown; url?: unknown }
      if (typeof parsed?.ts === 'string' && typeof parsed?.url === 'string') {
        records.push({ ts: parsed.ts, url: parsed.url })
      }
    } catch { /* 坏行跳过 */ }
  }
  return records
}

/**
 * 实例 run/open-external.jsonl 的记录数（POO-544 open-external guard）：wrapper 把验收
 * 实例的 shell.openExternal 拦成「录制不真开」，每次调用追加一行 {ts,url}。缺文件按 0，
 * 空行与坏行不计（口径 = readOpenExternalRecords）。stop 的结果 JSON 用它回报
 * open_external_count（--purge 前读取）。
 */
export function readOpenExternalCount(instanceDir: string): number {
  return readOpenExternalRecords(join(instanceDir, 'run', 'open-external.jsonl')).length
}

function parsePositiveInt(value: string | null | undefined, label: string): number {
  if (value === null || value === undefined || !/^\d+$/.test(value)) {
    throw new LiveAdminError('USAGE_ERROR', `${label} 必须是正整数，收到：${value ?? '(缺)'}`, 2)
  }
  const n = Number.parseInt(value, 10)
  if (n < 1 || n > 99999) {
    throw new LiveAdminError('USAGE_ERROR', `${label} 必须在 1 到 99999 之间，收到：${n}`, 2)
  }
  return n
}

function splitArgv(argv: string[]): { flags: Map<string, string | null>; positionals: string[] } {
  const flags = new Map<string, string | null>()
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (!arg.startsWith('--')) { positionals.push(arg); continue }
    const eq = arg.indexOf('=')
    if (eq > 0) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1))
      continue
    }
    const name = arg.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) { flags.set(name, next); i++ } else { flags.set(name, null) }
  }
  return { flags, positionals }
}

/** CLI 解析与用法校验（退出码 2 的部分在这里抛 LiveAdminError）。 */
export function parseCliArgs(argv: string[]): { command: 'launch' | 'stop'; options: LaunchOptions | StopOptions } {
  const { flags, positionals } = splitArgv(argv)
  const command: 'launch' | 'stop' = positionals[0] === 'stop' ? 'stop' : 'launch'

  const instanceRaw = flags.get('instance')
  const instance = instanceRaw === undefined && process.env.POLO_LIVE_ADMIN_INSTANCE
    ? parsePositiveInt(process.env.POLO_LIVE_ADMIN_INSTANCE, '--instance（含环境变量 POLO_LIVE_ADMIN_INSTANCE）')
    : instanceRaw !== undefined ? parsePositiveInt(instanceRaw, '--instance') : undefined

  // launch 与 stop 都收 --instance-root（stop 靠它推回同一实例目录）；解析期就做 UNSAFE 校验。
  const instanceRoot = validateInstanceRoot(flags.get('instance-root') ?? undefined)

  if (command === 'stop') {
    for (const flag of ['admin-url', 'fake-admin', 'account', 'debug-port', 'viewer-url', 'seed-connectors']) {
      if (flags.has(flag)) {
        throw new LiveAdminError('USAGE_ERROR', `stop 子命令不接受 --${flag}`, 2)
      }
    }
    const options: StopOptions = {
      instance,
      instanceRoot,
      repoRoot: flags.get('repo-root') ?? undefined,
      evidenceDir: flags.get('evidence-dir') ?? undefined,
      purge: flags.has('purge'),
    }
    return { command, options }
  }

  const adminUrl = flags.get('admin-url') ?? undefined
  const fakeAdmin = flags.has('fake-admin')
  if (!adminUrl && !fakeAdmin) {
    throw new LiveAdminError('USAGE_ERROR', '--admin-url 与 --fake-admin 必须二选一', 2, '示例：bun apps/electron/e2e/live-admin/launch.ts --fake-admin --instance 907')
  }
  if (adminUrl && fakeAdmin) {
    throw new LiveAdminError('USAGE_ERROR', '--admin-url 与 --fake-admin 只能二选一', 2)
  }
  if (adminUrl) {
    let parsed: URL
    try { parsed = new URL(adminUrl) } catch {
      throw new LiveAdminError('USAGE_ERROR', `--admin-url 不是合法地址：${adminUrl}`, 2)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new LiveAdminError('USAGE_ERROR', '--admin-url 只接受 http 与 https 地址', 2)
    }
  }
  const debugPortRaw = flags.get('debug-port')
  let debugPort: number | undefined
  if (debugPortRaw !== undefined) {
    debugPort = parsePositiveInt(debugPortRaw, '--debug-port')
    if (debugPort < 1 || debugPort > 65535) {
      throw new LiveAdminError('USAGE_ERROR', `--debug-port 必须在 1 到 65535 之间，收到：${debugPort}`, 2)
    }
  }
  // POO-432：分享服务地址覆盖（仅回环 origin），非法值在解析期就拒。
  const viewerUrl = validateViewerUrl(flags.get('viewer-url') ?? undefined)
  // POO-546：连接器身份夹具播种旗标（布尔；夹具缺失在启动链里显式失败）。
  const seedConnectors = flags.has('seed-connectors')
  const options: LaunchOptions = {
    adminUrl,
    fakeAdmin,
    accountProfile: flags.get('account') ?? undefined,
    viewerUrl,
    instance,
    instanceRoot,
    repoRoot: flags.get('repo-root') ?? undefined,
    evidenceDir: flags.get('evidence-dir') ?? undefined,
    debugPort,
    seedConnectors,
  }
  return { command, options }
}

/**
 * 硬检查：生产地址永不作为验收目标。传入地址的主机名与仓库默认配置里
 * defaults.adminUrl 的主机名相同（不区分大小写）就拒绝。任何进程启动之前调用。
 */
export function validateAdminUrl(adminUrl: string, repoRoot: string): URL {
  let parsed: URL
  try { parsed = new URL(adminUrl) } catch {
    throw new LiveAdminError('USAGE_ERROR', `--admin-url 不是合法地址：${adminUrl}`, 2)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LiveAdminError('USAGE_ERROR', '--admin-url 只接受 http 与 https 地址', 2)
  }
  const defaultsFile = join(repoRoot, 'apps', 'electron', 'resources', 'config-defaults.json')
  let prodHost = ''
  try {
    const defaults = JSON.parse(readFileSync(defaultsFile, 'utf8')) as { defaults?: { adminUrl?: string } }
    prodHost = new URL(defaults.defaults?.adminUrl ?? '').hostname
  } catch (error) {
    throw new LiveAdminError('DEFAULTS_UNREADABLE', `无法读取仓库默认配置 ${defaultsFile}：${error instanceof Error ? error.message : String(error)}`, 1)
  }
  // 按 hostname（不带端口）比较，并去掉全部末尾的点：`prod.example.com.`、`prod.example.com..`
  // （URL 解析保留多点，DNS 把它们当根）与 `prod.example.com:8443` 指向同一台生产主机，都不能放行。
  const requestHost = parsed.hostname.replace(/\.+$/, '').toLowerCase()
  const productionHost = prodHost.replace(/\.+$/, '').toLowerCase()
  if (productionHost && requestHost === productionHost) {
    throw new LiveAdminError(
      'ADMIN_URL_IS_PRODUCTION',
      `拒绝启动：--admin-url 的主机名 ${parsed.host} 与生产地址的主机名相同。生产地址不作为验收目标。`,
      2,
      '验收请用预发地址（--admin-url https://staging.admin.z-h-ai.com/）或本地假服务（--fake-admin）。',
    )
  }
  return parsed
}

/** 账号档案：fake 档案是内置测试夹具；其余从受限账号文件读（默认 0600 校验）。 */
export async function loadAccountProfile(profile: string, filePath?: string): Promise<AccountProfile> {
  if (profile === 'fake') {
    return { identifier: 'fake-acceptance', password: 'fake-only-not-a-real-secret' }
  }
  const file = filePath?.trim() || process.env.POLO_ACCEPTANCE_ACCOUNTS_FILE?.trim() || join(homedir(), '.polo-acceptance', 'accounts.json')
  if (!existsSync(file)) {
    throw new LiveAdminError('ACCOUNT_FILE_MISSING', `账号文件不存在：${file}`, 1, '等建账号的卡把账号写进该文件（格式见 SKILL.md），或先用 --fake-admin。')
  }
  const mode = statSync(file).mode & 0o777
  if (mode !== 0o600) {
    throw new LiveAdminError('ACCOUNT_FILE_NOT_PRIVATE', `账号文件权限不是 0600：${file}（当前 ${(mode & 0o777).toString(8)}）`, 1, 'chmod 600 该文件后重试。')
  }
  let parsed: { accounts?: Record<string, { identifier?: string; password?: string }> }
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // message 只带文件路径：解析器的原始错误会回显出错处的标识符原文，可能带着密码。
    throw new LiveAdminError('ACCOUNT_FILE_INVALID', `账号文件不是合法 JSON：${file}`, 1)
  }
  const entry = parsed.accounts?.[profile]
  if (!entry || typeof entry.identifier !== 'string' || typeof entry.password !== 'string') {
    throw new LiveAdminError('ACCOUNT_PROFILE_MISSING', `账号文件里没有档案 ${profile}：${file}`, 1, '可用档案见文件 accounts 键下的键名。')
  }
  return { identifier: entry.identifier, password: entry.password }
}

/** 协议处理器快照：只在 macOS 做；其他平台记 supported:false。 */
export async function readProtocolHandler(): Promise<HandlerSnapshot> {
  if (process.platform !== 'darwin') return { supported: false, schemes: {} }
  const result = spawnSync('osascript', ['-l', 'JavaScript', '-e', JXA_HANDLER_SOURCE, 'status'], { encoding: 'utf8', timeout: 30000 })
  if (result.status !== 0) {
    throw new LiveAdminError('HANDLER_SNAPSHOT_FAILED', `协议处理器快照失败：${(result.stderr ?? result.stdout ?? '').trim().slice(0, 200)}`, 1)
  }
  try {
    const parsed = JSON.parse((result.stdout ?? '').trim()) as { schemes: Record<string, HandlerEntry | null> }
    return { supported: true, schemes: parsed.schemes }
  } catch (error) {
    throw new LiveAdminError('HANDLER_SNAPSHOT_FAILED', `协议处理器快照输出不是合法 JSON：${error instanceof Error ? error.message : String(error)}`, 1)
  }
}

function handlerSame(a: HandlerSnapshot, b: HandlerSnapshot): boolean {
  if (!a.supported || !b.supported) return true
  return SCHEMES.every((s) => (a.schemes[s]?.path ?? null) === (b.schemes[s]?.path ?? null))
}

// ------------------------------------------------------------------ 路径与仓库根

function defaultRepoRoot(): string {
  // 脚本在 <root>/apps/electron/e2e/live-admin/，往上四级。
  return resolve(import.meta.dir, '..', '..', '..', '..')
}

function resolveRepoRoot(repoRootOption?: string, requireBuild = true): string {
  const root = resolve(repoRootOption ?? defaultRepoRoot())
  const mainBundle = join(root, 'apps', 'electron', 'dist', 'main.cjs')
  // 收尾不要求构建产物还在（产物清掉之后也要能收尾运行中的实例）。
  if (requireBuild && !existsSync(mainBundle)) {
    throw new LiveAdminError(
      'BUILD_OUTPUT_MISSING',
      `该目录不是带客户端构建产物的仓库根：${mainBundle} 不存在`,
      1,
      '先在仓库根执行 bun run electron:build，或用 --repo-root 指向已构建的工作树。',
    )
  }
  return root
}

function resolveElectronBin(repoRoot: string): string {
  const real = join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  if (existsSync(real)) return real
  const shim = join(repoRoot, 'node_modules', '.bin', 'electron')
  if (existsSync(shim)) return shim
  throw new LiveAdminError('ELECTRON_MISSING', `Electron 可执行文件不存在（${real} 与 ${shim} 都没有）`, 1, '先在仓库根执行 bun install。')
}

/** 实例目录与证据目录都必须在工作树之外（login.ts 建证据目录之前也调用）。 */
export function assertOutsideRepo(path: string, repoRoot: string, label: string): void {
  if (isInside(path, repoRoot)) {
    throw new LiveAdminError('PATH_INSIDE_WORKTREE', `${label} 落在工作树内，拒绝：${path}`, 2, '请用工作树之外的目录。')
  }
}

// ------------------------------------------------------------------ 终止（三段式）

/**
 * 收尾：只给命令行里带 marker 路径的进程发信号。
 * 先经 CDP 调 window.electronAPI.menuQuit() 等正常退出（10 秒），不行 SIGTERM（10 秒）、SIGKILL（5 秒）；
 * 发信号前记下子孙进程，主进程没了以后还在的 TERM 再 KILL。假服务进程同样按标记处理。
 */
export async function terminateLaunched(session: {
  pid: number
  marker: string
  cdp_ws_url: string
  debug_port: number
  fake_admin_pid?: number | null
  fake_admin_marker?: string | null
}, expectedMarker: string): Promise<TerminateReceipt> {
  // 入口先断言 marker 与本实例算出的包装入口路径严格一致：损坏或被改短的会话文件不能用来定位
  // 要结束的进程（只查后缀会放过 `instance-908/run/...` 这类改短的写法，错杀别的实例）。
  if (!expectedMarker || session.marker !== expectedMarker) {
    throw new LiveAdminError(
      'SESSION_CORRUPT',
      `会话文件损坏：marker 不是本实例的包装入口路径（${session.marker ? String(session.marker).slice(0, 120) : '(空)'}）`,
      1,
      '实例目录可能被手工改动过；用 stop --purge 清理后重新启动。',
    )
  }
  const signaled: number[] = []
  const descendantsCleaned: number[] = []
  let quitVia = 'not-running'

  const markerRows = (): { pid: number; command: string }[] =>
    processesWithMarker(session.marker).filter((r) => isClientShapedCommand(r.command, session.marker))

  const ours = markerRows()
  const mainAlive = ours.some((r) => r.pid === session.pid) || (alive(session.pid) && commandLineOf(session.pid).includes(session.marker))

  // 记下子孙（发信号前）。
  const recordedDescendants = mainAlive ? descendantPids(session.pid) : []

  if (mainAlive) {
    // 第一段：CDP 正常退出。
    let quitRequested = false
    try {
      const wsUrl = await fetchBrowserWsUrl(session.debug_port, 3000)
      const cdp = await CdpClient.connect(wsUrl, 5000)
      try {
        const main = await attachMainWindow(cdp, 10000)
        const hasApi = await evaluate<boolean>(
          main,
          '(() => { const api = window.electronAPI; if (api && typeof api.menuQuit === "function") { try { api.menuQuit(); return true } catch { return false } } return false })()',
        )
        quitRequested = hasApi === true
      } finally {
        cdp.close()
      }
    } catch { quitRequested = false }
    if (quitRequested) {
      quitVia = 'menuQuit'
      const deadline = Date.now() + 10000
      while (Date.now() < deadline && markerRows().length > 0) await sleep(300)
    }

    // 第二段：SIGTERM。
    if (markerRows().length > 0) {
      quitVia = quitVia === 'menuQuit' ? 'menuQuit+SIGTERM' : 'SIGTERM'
      for (const row of markerRows()) {
        try { process.kill(row.pid, 'SIGTERM'); signaled.push(row.pid) } catch { /* 已退出 */ }
      }
      const deadline = Date.now() + 10000
      while (Date.now() < deadline && markerRows().length > 0) await sleep(300)
    }

    // 第三段：SIGKILL。
    if (markerRows().length > 0) {
      quitVia = `${quitVia}+SIGKILL`
      for (const row of markerRows()) {
        try { process.kill(row.pid, 'SIGKILL'); signaled.push(row.pid) } catch { /* 已退出 */ }
      }
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && markerRows().length > 0) await sleep(200)
    }
  }

  // 子孙残留清理。
  for (const pid of recordedDescendants) {
    if (!alive(pid)) continue
    const line = commandLineOf(pid)
    if (!line.includes(session.marker) && !/\s--type=/.test(line)) continue // 不属于本实例的进程不碰
    try { process.kill(pid, 'SIGTERM'); descendantsCleaned.push(pid) } catch { /* 已退出 */ }
  }
  if (descendantsCleaned.length > 0) {
    await sleep(2000)
    for (const pid of descendantsCleaned) {
      if (alive(pid)) { try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ } }
    }
  }

  // 假服务进程（只认命令行带着本实例假服务标记路径的；没有标记就不碰，不按名字结束）。
  if (session.fake_admin_pid && alive(session.fake_admin_pid)) {
    const line = commandLineOf(session.fake_admin_pid)
    const isOurs = session.fake_admin_marker ? line.includes(session.fake_admin_marker) : false
    if (isOurs) {
      try { process.kill(session.fake_admin_pid, 'SIGTERM'); signaled.push(session.fake_admin_pid) } catch { /* 已退出 */ }
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && alive(session.fake_admin_pid)) await sleep(200)
      if (alive(session.fake_admin_pid)) { try { process.kill(session.fake_admin_pid, 'SIGKILL') } catch { /* 已退出 */ } }
      quitVia = `${quitVia}+fake-admin`
    }
  }

  await sleep(500)
  const noResidual = markerRows().length === 0
  return { quit_via: quitVia, signaled_pids: signaled, descendants_cleaned: descendantsCleaned, no_residual_process: noResidual }
}

// ------------------------------------------------------------------ 启动

/**
 * 七项核对：读回 adminUrl、wrapper 诊断（HOME 与 userData）、协议注册回执、
 * 运行时发现文件落位、userData 写入、协议处理器不变、open-external guard 显形就位。
 * 任一不过抛 LiveAdminError。
 */
export async function verifyAfterLaunch(
  session: SessionInfo,
  instanceDir: string,
  expectedAdminUrl: string,
  main: CdpSession,
  /** 第 7 项等 diag 刷新的预算；单测注入短预算验证失败路径。 */
  guardWaitMs: number = WAIT_TIMEOUT_MS,
): Promise<LaunchEvidence> {
  const configJsonPath = join(instanceDir, 'config', 'config.json')
  const diagPath = join(instanceDir, 'run', 'wrapper-diag.json')
  const registrationsPath = join(instanceDir, 'run', 'protocol-registrations-blocked.json')
  const runtimeFile = join(instanceDir, 'runtime', 'electron.json')
  const userDataInstanceDir = join(instanceDir, 'user-data', `instance-${session.instance}`)

  const readJsonWhile = async function <T>(file: string, timeoutMs: number): Promise<T | null> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (existsSync(file)) {
        try { return JSON.parse(readFileSync(file, 'utf8')) as T } catch { /* 半截文件，继续等 */ }
      }
      await sleep(300)
    }
    return null
  }

  // 1) adminUrl 未被重置（去尾斜杠比）。
  const normalize = (s: string) => (s.endsWith('/') && s.length > 1 ? s.slice(0, -1) : s)
  let adminUrlRead: string | null = null
  {
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    while (Date.now() < deadline) {
      try {
        const stored = JSON.parse(readFileSync(configJsonPath, 'utf8')) as { adminUrl?: string }
        if (typeof stored.adminUrl === 'string' && stored.adminUrl) { adminUrlRead = stored.adminUrl; break }
      } catch { /* 继续等 */ }
      await sleep(300)
    }
  }
  const adminUrlUnchanged = adminUrlRead !== null && normalize(adminUrlRead) === normalize(expectedAdminUrl)
  if (!adminUrlUnchanged) {
    throw new LiveAdminError(
      'ADMIN_URL_RESET',
      `客户端把隔离 config.json 的 adminUrl 重置成了 ${adminUrlRead ?? '(空)'}（期望 ${expectedAdminUrl}）`,
      1,
      '确认 config.json 带 workspaces: []，并查看 run/client-stderr.log。',
    )
  }

  // 2) HOME 与 userData 生效（wrapper 诊断文件；app.getPath('home') 也必须落在实例 home）。
  const diag = await readJsonWhile<{ homedir?: string; app_home?: string; user_data?: string }>(diagPath, WAIT_TIMEOUT_MS)
  if (!diag) throw new LiveAdminError('HOME_NOT_APPLIED', `包装入口没有写出诊断文件 ${diagPath}`, 1, '查看 run/client-stderr.log 是否包装入口抛错。')
  if (diag.homedir !== join(instanceDir, 'home')) {
    throw new LiveAdminError('HOME_NOT_APPLIED', `os.homedir() 不是实例 home：${String(diag.homedir)}`, 1, 'HOME 环境变量没有生效。')
  }
  // app.getPath('home') 只记布尔、不阻断：macOS 的 NSHomeDirectory 不跟随 HOME 环境变量
  // （2026-12-08 假服务探针实测：HOME 指到实例 home 时 app_home 仍是系统家目录 /Users/wow，
  // 两边取真实路径后也不等），硬门槛会让每次启动都失败。按 app home 解析的路径
  // （如 auto-update 的更新缓存）会落在实例外，属已知局限，见 SKILL.md「环境变量接不住的」。
  const appHomeRaw = typeof diag.app_home === 'string' ? diag.app_home : ''
  const appHomeApplied = sameRealPath(appHomeRaw, join(instanceDir, 'home'))
  if (!appHomeApplied) {
    info(`警告：app.getPath('home') 没有跟随 HOME（实测 ${appHomeRaw || '(缺)'}，期望 ${join(instanceDir, 'home')}）；按 app home 解析的路径（如 auto-update 更新缓存）会落在实例外，已记入 evidence.app_home_applied。`)
  }
  if (diag.user_data !== join(instanceDir, 'user-data')) {
    throw new LiveAdminError('USERDATA_NOT_ISOLATED', `userData 不是实例目录：${String(diag.user_data)}`, 1)
  }

  // 3) 协议注册被拦下的回执：poloai 与 polo 都有记录（wrapper 写的是裸数组）。
  const registrationsRaw = await readJsonWhile<{ registrations?: { scheme?: string }[] } | { scheme?: string }[]>(registrationsPath, WAIT_TIMEOUT_MS)
  const registrationEntries: { scheme?: string }[] = Array.isArray(registrationsRaw)
    ? registrationsRaw
    : registrationsRaw?.registrations ?? []
  const blockedSchemes = [...new Set(registrationEntries.map((r) => r.scheme ?? '').filter(Boolean))]
  const guardConfirmed = SCHEMES.every((s) => blockedSchemes.includes(s))
  if (!guardConfirmed) {
    throw new LiveAdminError(
      'PROTOCOL_GUARD_UNCONFIRMED',
      `协议注册拦截回执缺 scheme：需要 poloai 与 polo，实际 ${JSON.stringify(blockedSchemes)}`,
      1,
      '客户端可能没有触发协议注册，或包装入口没拦住。',
    )
  }

  // 4) 运行时发现文件落在实例目录。
  const runtimeDeadline = Date.now() + WAIT_TIMEOUT_MS
  while (!existsSync(runtimeFile)) {
    if (Date.now() > runtimeDeadline) {
      throw new LiveAdminError('RUNTIME_DISCOVERY_NOT_IN_PROFILE', `运行时发现文件没有出现：${runtimeFile}`, 1)
    }
    await sleep(300)
  }

  // 5) userData 里出现文件（客户端真的在写实例目录）。
  const udDeadline = Date.now() + WAIT_TIMEOUT_MS
  let udCount = 0
  while (Date.now() < udDeadline) {
    try { udCount = readdirSync(userDataInstanceDir).length } catch { udCount = 0 }
    if (udCount > 0) break
    await sleep(300)
  }
  if (udCount === 0) {
    throw new LiveAdminError('USERDATA_NOT_WRITTEN', `客户端没有写进 ${userDataInstanceDir}`, 1)
  }

  // 6) 协议处理器与启动前一致（macOS）。
  const handlerAfter = await readProtocolHandler()
  const handlerChanged = !handlerSame(session.handler_before, handlerAfter)
  if (handlerChanged) {
    throw new LiveAdminError(
      'PROTOCOL_HANDLER_CHANGED',
      `协议处理器在启动期间被改变：之前 ${JSON.stringify(session.handler_before.schemes)} → 现在 ${JSON.stringify(handlerAfter.schemes)}`,
      1,
      '已终止验收进程。恢复办法：重启一次日常客户端，或按快照手工恢复。',
    )
  }

  // 7) open-external guard 显形核对（POO-544）：wrapper-diag 的 open_external_guard 节必须
  //    main_hooked / ipc_channel / preload_registered_sessions≥1 全就位——guard 静默缺失会在
  //    真机重演「确认页开进用户日常浏览器」（AOG-01 抓过 preload 盲区）。preload 注册在
  //    ready 之后异步刷新 diag，启动初期的快照可能还是 0，所以轮询等就位而非读一次就判。
  const guardDeadline = Date.now() + guardWaitMs
  let guard: OpenExternalGuardDiag | undefined
  while (Date.now() < guardDeadline) {
    try {
      guard = (JSON.parse(readFileSync(diagPath, 'utf8')) as { open_external_guard?: OpenExternalGuardDiag }).open_external_guard
    } catch { guard = undefined }
    if (guard?.main_hooked && guard?.ipc_channel && (guard.preload_registered_sessions ?? 0) >= 1) break
    await sleep(300)
  }
  const guardSnapshot: OpenExternalGuardDiag = guard ?? {}
  if (!guardSnapshot.main_hooked || !guardSnapshot.ipc_channel || (guardSnapshot.preload_registered_sessions ?? 0) < 1) {
    throw new LiveAdminError(
      'OPEN_EXTERNAL_GUARD_NOT_INSTALLED',
      `wrapper-diag 的 open_external_guard 未就位：${JSON.stringify(guardSnapshot)}`,
      1,
      '主进程挂钩、IPC 通道、preload 注册任一缺失都会让验收实例向系统浏览器真开页面；查 run/client-stderr.log、run/wrapper-diag.json 与 run/guard-preload.cjs。',
    )
  }

  return {
    homedir_applied: true,
    app_home_applied: appHomeApplied,
    admin_url_unchanged: true,
    protocol_registrations_blocked: blockedSchemes,
    runtime_discovery_in_profile: true,
    protocol_handler_changed: false,
    build_older_than_head: false,
    open_external_guard: guardSnapshot,
  }
}

/** 启动隔离客户端（Plan 决定一节的完整顺序）。 */
export async function launchIsolatedClient(options: LaunchOptions): Promise<LaunchResult> {
  // 0) 程序化调用的用法校验：两个开关都不给就不起客户端（CLI 路径由 parseCliArgs 拦）。
  if (!options.adminUrl && !options.fakeAdmin) {
    throw new LiveAdminError('USAGE_ERROR', '--admin-url 与 --fake-admin 必须二选一', 2, '示例：launchIsolatedClient({ fakeAdmin: true, instance: 907 })')
  }

  // 1) 仓库根与构建产物、Electron 可执行文件。
  const repoRoot = resolveRepoRoot(options.repoRoot)
  const electronBin = resolveElectronBin(repoRoot)
  const mainBundle = join(repoRoot, 'apps', 'electron', 'dist', 'main.cjs')

  // 2) 硬检查：生产地址永不作为验收目标（任何进程启动之前）。
  let adminUrl: string
  let adminUrlSource: 'argument' | 'fake-admin'
  if (options.adminUrl) {
    validateAdminUrl(options.adminUrl, repoRoot)
    adminUrl = options.adminUrl
    adminUrlSource = 'argument'
  } else {
    adminUrl = '' // 假服务起来后填
    adminUrlSource = 'fake-admin'
  }

  // 2.5) 先取账号档案：账号缺失在起任何进程之前失败，不要等客户端起来后到登录时才发现。
  const profileName = options.fakeAdmin ? 'fake' : options.accountProfile ?? ''
  await loadAccountProfile(profileName)

  // 2.6) 分享服务地址覆盖（POO-432）：程序化调用不经 parseCliArgs，这里同样只放行
  // 回环 origin；生效值写入子进程环境 POLO_AI_VIEWER_URL（buildChildEnv 会剥掉外层
  // 的 POLO_AI_*，因此必须在隔离环境建好之后写入）。
  const viewerUrl = validateViewerUrl(options.viewerUrl)

  // 3) 实例号与目录（--instance-root 指定时实例目录是 <root>/instance-<N>；程序化调用
  // 不经 parseCliArgs，这里再校验一次 UNSAFE）。
  const instance = options.instance ?? INSTANCE_DEFAULT
  const instanceRoot = validateInstanceRoot(options.instanceRoot)
  const instanceDir = resolveInstanceDir(repoRoot, instance, instanceRoot)
  assertOutsideRepo(instanceDir, repoRoot, '实例目录')
  if (instanceRoot) mkdirSync(instanceRoot, { recursive: true, mode: 0o700 })
  const baseDir = resolve(instanceDir, '..', '..', '..')
  mkdirSync(baseDir, { recursive: true, mode: 0o700 })

  // 目录可写性提前失败（例如 POLO_LIVE_ADMIN_BASE 指到只读目录）。
  try {
    mkdirSync(instanceDir, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new LiveAdminError(
      'PROFILE_DIR_NOT_WRITABLE',
      `实例目录不可写：${instanceDir}（${error instanceof Error ? error.message : String(error)}）`,
      1,
      '检查 POLO_LIVE_ADMIN_BASE 指向的目录权限。',
    )
  }

  // 4) 已有活着的实例就报错；否则清空重建。判活按标记路径查进程，不只认会话文件：
  // 启动中途被打断会留下没有会话文件的客户端，删它脚下的实例目录之前必须先发现它。
  const wrapperMarker = join(instanceDir, 'run', basename(MARKER_SUFFIX))
  const survivors = processesWithMarker(wrapperMarker)
  if (survivors.length > 0) {
    throw new LiveAdminError(
      'INSTANCE_ALREADY_RUNNING',
      `实例 ${instance} 已有活着的客户端（${survivors.map((r) => `pid ${r.pid}`).join('、')}）`,
      1,
      `先执行 stop：bun apps/electron/e2e/live-admin/launch.ts stop --instance ${instance}`,
    )
  }
  const sessionFile = join(instanceDir, 'session.json')
  if (existsSync(sessionFile)) {
    try {
      const stale = JSON.parse(readFileSync(sessionFile, 'utf8')) as SessionInfo
      const staleMarkerOk = typeof stale.marker === 'string' && stale.marker.endsWith(MARKER_SUFFIX)
      if (stale.pid && staleMarkerOk && alive(stale.pid) && commandLineOf(stale.pid).includes(stale.marker)) {
        throw new LiveAdminError(
          'INSTANCE_ALREADY_RUNNING',
          `实例 ${instance} 已有活着的客户端（pid ${stale.pid}）`,
          1,
          `先执行 stop：bun apps/electron/e2e/live-admin/launch.ts stop --instance ${instance}`,
        )
      }
    } catch (error) {
      if (error instanceof LiveAdminError) throw error
      // 会话文件坏了视同没有实例（活进程已由上面的标记检查兜住）。
    }
  }
  // 3.9) 连接器身份夹具播种的预检（POO-546，--seed-connectors；审查 P3-1/G4）：
  // 带旗标启动时在清空实例目录之前完成全部纯读操作（夹具存在性 + 账号记录解析）；
  // 夹具缺失（SEED_CONNECTORS_MISSING）或记录损坏（SEED_CONNECTORS_INVALID）都在
  // rmSync 之前以退出码 2 失败，实例目录原样保留（不被整份抹掉后再发现播不了种）。
  const seedPlan = options.seedConnectors ? assertSeedableIdentities(resolveConnectorIdentitiesDir()) : null

  rmSync(instanceDir, { recursive: true, force: true })
  for (const dir of ['config', 'credentials', 'home', 'user-data', 'logs', 'runtime', 'run']) {
    mkdirSync(join(instanceDir, dir), { recursive: true, mode: 0o700 })
  }

  // 4.5) 连接器身份夹具播种（POO-546，--seed-connectors）：实例目录刚被整份重建，
  // 必须在拉起任何进程（假服务、客户端）之前把夹具拷回 config/connectors；
  // 只做拷贝与合并写入（解析已在 3.9 的播种计划里完成，G4），不再读夹具。
  const seededConnectors = seedPlan ? applySeedConnectorIdentities(instanceDir, seedPlan) : []

  // 4.6) 授权窗登录态分区播种（POO-588，同一旗标播两份夹具）：lark-cli 身份播完随后逐个
  // 支持的平台尝试分区播种。分区夹具缺失不阻塞（D3：它有「首次采集前必然不存在」的生命
  // 周期，硬错误会打断 POO-546 已验收的既有用法），只记进结果并提示先采集一次；非支持
  // 平台不播种（分区机制未验证，POO-588「不做」）。
  const seededAuthPartitions = seedPlan ? seedAuthPartitionsForPlan(instanceDir, seedPlan) : []

  // 播种实际用的夹具根固化进会话文件（见 SessionInfo.connector_identities_dir）：
  // stop 回采读它，不按 stop 时刻的环境变量重解析。
  const connectorIdentitiesDir = seedPlan ? seedPlan.identitiesDir : null

  // 5) 证据目录（可选；--evidence-dir 或环境变量 POLO_ACCEPTANCE_EVIDENCE_DIR）。
  const evidenceDir: string | null = pickEvidenceDir(options.evidenceDir)
  if (evidenceDir) {
    assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
  }

  // 6) 假服务（先于一切客户端进程）。
  let fakeAdmin: FakeAdminHandle | null = null
  if (options.fakeAdmin) {
    fakeAdmin = await startFakeAdmin({
      stateFile: join(instanceDir, 'run', 'fake-admin-state.json'),
      logFile: join(instanceDir, 'run', 'fake-admin-requests.jsonl'),
      scriptPath: join(import.meta.dir, 'fake-admin.ts'),
    })
    adminUrl = fakeAdmin.origin
  }

  // 客户端标准错误路径在 spawn 处赋值，统一出口（下面的 catch）用它补 stderrTail；
  // 它之前的失败（假服务、配置写入）没有客户端日志可带，stderrTail 维持缺省。
  let stderrPath: string | null = null
  try {
    // 7) 隔离 config.json（必须带 workspaces: []，否则客户端会整份重写成生产地址）与 config-defaults.json。
    writePrivate(join(instanceDir, 'config', 'config.json'), `${JSON.stringify({ workspaces: [], adminUrl }, null, 2)}\n`)
    const defaults = JSON.parse(readFileSync(join(repoRoot, 'apps', 'electron', 'resources', 'config-defaults.json'), 'utf8')) as Record<string, unknown>
    writePrivate(
      join(instanceDir, 'config', 'config-defaults.json'),
      JSON.stringify({
        ...defaults,
        defaults: { ...(defaults.defaults as Record<string, unknown>), adminUrl },
      }, null, 2),
    )

    // 8) 协议处理器快照（macOS）。
    const handlerBefore = await readProtocolHandler()

    // 9) 其他 Polo 实例（只看不动）。
    const others = otherPoloProcesses(instanceDir)

    // 10) 包装入口。
    const mainSha256 = sha256File(mainBundle)
    const runDir = join(instanceDir, 'run')
    const wrapperPath = join(runDir, 'launch-wrapper.cjs')
    writePrivate(join(runDir, 'wrapper-config.json'), JSON.stringify({
      wrapper_self: wrapperPath,
      main_bundle: mainBundle,
      main_sha256: mainSha256,
      user_data_dir: join(instanceDir, 'user-data'),
      logs_dir: join(instanceDir, 'logs'),
      registrations_file: join(runDir, 'protocol-registrations-blocked.json'),
      diag_file: join(runDir, 'wrapper-diag.json'),
      dialog_answer_file: join(runDir, 'open-dialog-answer.json'),
      dialog_calls_file: join(runDir, 'open-dialog-calls.jsonl'),
      message_box_answer_file: join(runDir, 'message-box-answer.json'),
      message_box_calls_file: join(runDir, 'message-box-calls.jsonl'),
      open_external_log: join(runDir, 'open-external.jsonl'),
      guard_preload_file: join(runDir, 'guard-preload.cjs'),
    }, null, 2))
    writePrivate(wrapperPath, WRAPPER_SOURCE)
    writePrivate(join(runDir, 'guard-preload.cjs'), GUARD_PRELOAD_SOURCE)

    // 11) 调试端口提前失败：指定端口被占用就不起进程。
    const requestedPort = options.debugPort ?? 0
    if (requestedPort !== 0) {
      const probe = spawnSync('nc', ['-z', '127.0.0.1', String(requestedPort)], { encoding: 'utf8', timeout: 3000 })
      if (probe.status === 0) {
        throw new LiveAdminError(
          'DEBUG_PORT_IN_USE',
          `调试端口 127.0.0.1:${requestedPort} 已被占用`,
          1,
          '换 --debug-port，或省略让系统分配。',
        )
      }
    }

    // 12) 起客户端（detached，脱离后仍存活）。
    const childEnv = buildChildEnv(process.env as Record<string, string | undefined>, instanceDir, instance)
    if (viewerUrl) childEnv.POLO_AI_VIEWER_URL = viewerUrl
    const stdoutPath = join(runDir, 'client-stdout.log')
    stderrPath = join(runDir, 'client-stderr.log')
    const stdoutFd = openSync(stdoutPath, 'a', 0o600)
    const stderrFd = openSync(stderrPath, 'a', 0o600)
    const stderrOffset = existsSync(stderrPath) ? statSync(stderrPath).size : 0
    const child = spawn(electronBin, [`--remote-debugging-port=${requestedPort}`, wrapperPath], {
      cwd: repoRoot,
      env: childEnv,
      stdio: ['ignore', stdoutFd, stderrFd],
      detached: true,
    })
    child.unref()
    closeSync(stdoutFd)
    closeSync(stderrFd)
    const spawnedPid = child.pid ?? 0
    if (!spawnedPid) {
      throw new LiveAdminError('SPAWN_FAILED', '客户端进程没有起来', 1, undefined, stderrTail(stderrPath))
    }

    // 从这里到返回结果都在清理范围内：任何一步抛错都终止刚起的客户端（含七项核对与写会话文件）。
    let mainPid = spawnedPid
    let debugPort = 0
    let wsUrl = ''
    try {
      // 13) 取调试端口（按字节偏移，60 秒）。
      {
        const deadline = Date.now() + WAIT_TIMEOUT_MS
        while (Date.now() < deadline) {
          if (!markerAlive(spawnedPid, wrapperPath)) {
            throw new LiveAdminError('CLIENT_EXITED_EARLY', `客户端在启动期间退出（pid ${spawnedPid}）`, 1, undefined, stderrTail(stderrPath))
          }
          try {
            const text = readFileSync(stderrPath)
            const port = extractDevToolsPort(text, stderrOffset)
            if (port) {
              const url = await fetchBrowserWsUrl(port, 2000).catch(() => null)
              if (url) { debugPort = port; wsUrl = url; break }
            }
          } catch { /* stderr 还没落盘 */ }
          await sleep(250)
        }
        if (!debugPort) {
          throw new LiveAdminError('DEBUG_PORT_TIMEOUT', `${WAIT_TIMEOUT_MS}ms 内没有在客户端标准错误里发现可用的 DevTools 端口`, 1, undefined, stderrTail(stderrPath))
        }
      }

      // 14) 真正的主进程 pid（.bin/electron fallback 时是 shim 的子进程）。
      {
        const mains = processesWithMarker(wrapperPath).filter((r) => /MacOS\/Electron(\s|$)/.test(r.command))
        if (mains.length > 0) mainPid = Math.min(...mains.map((r) => r.pid))
      }

      // 15) 连 CDP，等主窗口。
      let main: CdpSession
      try {
        const cdp = await CdpClient.connect(wsUrl)
        main = await attachMainWindow(cdp, WAIT_TIMEOUT_MS)
      } catch (error) {
        throw new LiveAdminError('CDP_CONNECT_FAILED', `CDP 连接或主窗口附着失败：${error instanceof Error ? error.message : String(error)}`, 1, undefined, stderrTail(stderrPath))
      }

      // 16) 七项核对。
      let evidence: LaunchEvidence
      try {
        evidence = await verifyAfterLaunch(
          {
            schema_version: 1,
            instance,
            repo_root: repoRoot,
            head: gitHead(repoRoot),
            main_bundle_sha256: mainSha256,
            admin_url: adminUrl,
            admin_url_source: adminUrlSource,
            account_profile: profileName,
            pid: mainPid,
            debug_port: debugPort,
            cdp_ws_url: wsUrl,
            profile_dir: instanceDir,
            marker: wrapperPath,
            user_data_dir: join(instanceDir, 'user-data', `instance-${instance}`),
            fake_admin_pid: fakeAdmin?.pid ?? null,
            handler_before: handlerBefore,
            other_instances_at_launch: others.map((o) => o.pid),
            connector_identities_dir: connectorIdentitiesDir,
            started_at: new Date().toISOString(),
          },
          instanceDir,
          adminUrl,
          main,
        )
      } catch (error) {
        try { main.cdp.close() } catch { /* 已关闭 */ }
        throw error
      }

      // 17) 构建产物早于 HEAD 的警告。
      const headTime = gitHeadCommitTime(repoRoot)
      const buildTime = statSync(mainBundle).mtime
      const buildOlderThanHead = headTime !== null && buildTime < headTime
      if (buildOlderThanHead) {
        info(`警告：构建产物（${mainBundle} 的修改时间早于 HEAD 提交时间），本次验的可能不是最新代码。请重新 bun run electron:build。`)
      }
      evidence.build_older_than_head = buildOlderThanHead

      // 18) 会话文件。
      const session: SessionInfo = {
        schema_version: 1,
        instance,
        repo_root: repoRoot,
        head: gitHead(repoRoot),
        main_bundle_sha256: mainSha256,
        admin_url: adminUrl,
        admin_url_source: adminUrlSource,
        account_profile: profileName,
        pid: mainPid,
        debug_port: debugPort,
        cdp_ws_url: wsUrl,
        profile_dir: instanceDir,
        marker: wrapperPath,
        user_data_dir: join(instanceDir, 'user-data', `instance-${instance}`),
        fake_admin_pid: fakeAdmin?.pid ?? null,
        handler_before: handlerBefore,
        other_instances_at_launch: others.map((o) => o.pid),
        connector_identities_dir: connectorIdentitiesDir,
        started_at: new Date().toISOString(),
      }
      writePrivate(sessionFile, `${JSON.stringify(session, null, 2)}\n`)

      try { main.cdp.close() } catch { /* 已关闭 */ }

      const result: LaunchResult = {
        ok: true,
        instance,
        pid: mainPid,
        debug_port: debugPort,
        admin_url: adminUrl,
        admin_url_source: adminUrlSource,
        account_profile: session.account_profile,
        profile_dir: instanceDir,
        session_file: sessionFile,
        cdp_ws_url: wsUrl,
        handler_before: handlerBefore,
        other_instances_at_launch: others.map((o) => o.pid),
        seeded_connectors: seededConnectors,
        seeded_auth_partitions: seededAuthPartitions,
        evidence,
      }
      if (evidenceDir) {
        writeFileSync(join(evidenceDir, 'launch-result.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
      }
      return result
    } catch (error) {
      // spawn 之后任何一步失败都终止刚起的客户端，不留残留进程。
      await terminateLaunched({
        pid: mainPid,
        marker: wrapperPath,
        cdp_ws_url: wsUrl,
        debug_port: debugPort,
        fake_admin_pid: fakeAdmin?.pid ?? null,
        fake_admin_marker: fakeAdmin?.marker ?? null,
      }, wrapperPath).catch(() => undefined)
      throw error
    }
  } catch (error) {
    // 启动链任何一步失败都带走刚起的假服务（客户端的清理在抛错点已做）。
    if (fakeAdmin) await fakeAdmin.close().catch(() => undefined)
    // 统一出口：客户端起过的失败都带 stderrTail（Plan 失败字段），六项核对等抛错点不再各自拼；
    // 日志读不到时置空串，保证失败输出字段形状一致（排障入口是 run/client-stderr.log 的末尾）。
    throw attachStderrTail(error, stderrPath)
  }
}

function markerAlive(pid: number, marker: string): boolean {
  return alive(pid) && commandLineOf(pid).includes(marker)
}

function gitHead(repoRoot: string): string {
  const result = spawnSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
  return (result.stdout ?? '').trim()
}

// ------------------------------------------------------------------ 收尾

/**
 * 收尾回采（POO-588，承 POO-548；两个 stop 分支共用，rmSync 之前调用）：lark-cli 身份与
 * 授权窗登录态分区「存在即采、先验活再写」，与是否 --purge 无关（D4）。实例目录不存在或
 * 里面没有可采物 → 全部 skipped 不报错（ACR-04）；回采本身的意外错误不拦收尾——夹具保持
 * 原样，错误只记类名（与预检第 7 项的兜底同规）。
 * 夹具根优先用 launch 播种时记进会话文件的 `connector_identities_dir`（旧会话文件没有该
 * 字段或值不对时回退环境变量解析）：回采侧按 stop 时刻环境变量解析可能与播种侧不同根，
 * 错根回采会把实例身份盖进用户真实的夹具。
 */
function recaptureForStop(
  instanceDir: string,
  recordedIdentitiesDir?: unknown,
): { recapturedConnectors: RecaptureOutcome; recapturedAuthPartition: RecaptureOutcome } {
  const recorded = typeof recordedIdentitiesDir === 'string' && recordedIdentitiesDir.trim() ? recordedIdentitiesDir : undefined
  const identitiesDir = recorded ?? resolveConnectorIdentitiesDir()
  const safe = (run: () => RecaptureOutcome, label: string): RecaptureOutcome => {
    try {
      return run()
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Unknown'
      return { status: 'kept-fixture', detail: `${label}回采未完成（内部错误：${name}），夹具保持原样` }
    }
  }
  // 平台清单与播种侧同源（AUTH_PARTITION_PLATFORMS），两边口径不分叉；当前清单只有一个
  // 平台，聚合结果与单平台逐字一致，平台增多时把各平台结果合并进 StopResult 的单条。
  const partitionOutcomes = (AUTH_PARTITION_PLATFORMS as readonly string[]).map((platform) =>
    safe(() => recaptureAuthPartition(instanceDir, resolveFixtureAuthPartitionDir(identitiesDir, platform)), '授权窗登录态分区'),
  )
  return {
    recapturedConnectors: safe(() => recaptureConnectors(instanceDir, identitiesDir), '连接器身份'),
    recapturedAuthPartition: mergeAuthPartitionOutcomes(partitionOutcomes),
  }
}

/** 多平台分区回采结果聚合成 StopResult 的单条：采了 > 保夹具 > 没有可采物（detail 逐平台拼接）。 */
function mergeAuthPartitionOutcomes(outcomes: RecaptureOutcome[]): RecaptureOutcome {
  if (outcomes.length === 1) return outcomes[0] as RecaptureOutcome
  for (const status of ['recaptured', 'kept-fixture'] as const) {
    const hits = outcomes.filter((outcome) => outcome.status === status)
    if (hits.length > 0) {
      return { status, detail: hits.map((outcome) => outcome.detail).join('；') }
    }
  }
  return { status: 'skipped', detail: outcomes.map((outcome) => outcome.detail).join('；') }
}

export async function stopIsolatedClient(options: StopOptions): Promise<StopResult> {
  const repoRoot = resolveRepoRoot(options.repoRoot, false)
  const instance = options.instance ?? INSTANCE_DEFAULT
  // 与 launch 同一条推导（含 --instance-root）：推回同一实例目录，--purge 才只删它不误删别的；
  // UNSAFE 的根在删任何东西之前就拒绝。
  const instanceRoot = validateInstanceRoot(options.instanceRoot)
  const instanceDir = resolveInstanceDir(repoRoot, instance, instanceRoot)
  const sessionFile = join(instanceDir, 'session.json')
  const wrapperMarker = join(instanceDir, 'run', 'launch-wrapper.cjs')

  if (!existsSync(sessionFile)) {
    // 没有会话文件（实例从未启动，或启动在写会话前被打断）也能收尾：INSTANCE_ALREADY_RUNNING
    // 的 hint 指向 stop，这里不能走不通。仍按标记纪律（B6）：候选只取客户端形态、命令行带本实例
    // 包装入口路径的进程；一个都没有就是 not-running，不算失败。主进程被信号之后才按 --type=
    // 清理子孙（terminateLaunched 的既有顺序）。无会话基线，下面两个基线字段置 null。
    // 候选必须同时带调试端口参数并以标记路径结尾（isClientShapedCommand）：命令行恰好含
    // 标记路径的其他进程（如以其为参数打开的编辑器）绝不能成为候选。
    const rows = processesWithMarker(wrapperMarker).filter((r) => isClientShapedCommand(r.command, wrapperMarker))
    const receipt: TerminateReceipt = rows.length > 0
      ? await terminateLaunched({
          pid: Math.min(...rows.map((r) => r.pid)),
          marker: wrapperMarker,
          cdp_ws_url: '',
          debug_port: 0,
          fake_admin_pid: null,
          fake_admin_marker: null,
        }, wrapperMarker)
      : { quit_via: 'not-running', signaled_pids: [], descendants_cleaned: [], no_residual_process: true }
    const openExternalCount = readOpenExternalCount(instanceDir) // --purge 删除前读
    // 收尾回采（POO-588）：rmSync 之前把实例里还活着的身份与授权窗登录态分区采回夹具。
    // 没有会话文件就没有播种根可读，按环境变量解析（与旧行为一致）。
    const recapture = recaptureForStop(instanceDir)
    if (options.purge) {
      rmSync(instanceDir, { recursive: true, force: true })
    }
    const result: StopResult = {
      ok: true,
      instance,
      quit_via: receipt.quit_via,
      had_session: false,
      protocol_handler_changed: null, // 无启动前的快照可比较；包装入口本就拦掉协议注册
      no_residual_process: receipt.no_residual_process,
      other_instances_still_running: null,
      purged: options.purge,
      profile_dir: options.purge ? '(已删除)' : instanceDir,
      open_external_count: openExternalCount,
      recaptured_connectors: recapture.recapturedConnectors,
      recaptured_auth_partition: recapture.recapturedAuthPartition,
    }
    if (options.evidenceDir) {
      const dir = resolve(options.evidenceDir)
      assertOutsideRepo(dir, repoRoot, '证据目录')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(join(dir, 'stop-result.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
    }
    return result
  }
  const session = JSON.parse(readFileSync(sessionFile, 'utf8')) as SessionInfo

  const receipt = await terminateLaunched({
    pid: session.pid,
    marker: session.marker,
    cdp_ws_url: session.cdp_ws_url,
    debug_port: session.debug_port,
    fake_admin_pid: session.fake_admin_pid,
    fake_admin_marker: session.fake_admin_pid ? join(instanceDir, 'run', 'fake-admin-state.json') : null,
  }, wrapperMarker)

  const handlerAfter = await readProtocolHandler()
  const handlerChanged = !handlerSame(session.handler_before, handlerAfter)

  const stillRunning = session.other_instances_at_launch.filter((pid) => alive(pid))

  const openExternalCount = readOpenExternalCount(instanceDir) // --purge 删除前读
  // 收尾回采（POO-588）：此刻客户端进程已退出（terminateLaunched 完成）、rmSync 尚未执行，
  // 实例里的分区与身份就是这个实例运行期间最新的一份；验活只能离线做（读文件判据）。
  // 夹具根以 launch 播种时记进会话文件的为准（旧会话文件没有该字段时回退环境变量）。
  const recapture = recaptureForStop(instanceDir, session.connector_identities_dir)
  if (options.purge) {
    rmSync(instanceDir, { recursive: true, force: true })
  }

  const result: StopResult = {
    ok: true,
    instance,
    quit_via: receipt.quit_via,
    had_session: true,
    protocol_handler_changed: handlerChanged,
    no_residual_process: receipt.no_residual_process,
    other_instances_still_running: stillRunning,
    purged: options.purge,
    profile_dir: options.purge ? '(已删除)' : instanceDir,
    open_external_count: openExternalCount,
    recaptured_connectors: recapture.recapturedConnectors,
    recaptured_auth_partition: recapture.recapturedAuthPartition,
  }
  if (options.evidenceDir) {
    const dir = resolve(options.evidenceDir)
    assertOutsideRepo(dir, repoRoot, '证据目录')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'stop-result.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
  }
  return result
}

// ------------------------------------------------------------------ CLI 入口

/**
 * 统一出口用：给失败补上客户端标准错误末尾（已脱敏）。LiveAdminError 缺 stderrTail 时补
 * （客户端还没起过、stderrPath 为空则原样返回）；非 LiveAdminError 的原生错误包成
 * INTERNAL_ERROR 并附日志尾部——日志读不到就置空串，失败输出的字段形状恒一致
 * （排障入口仍是 run/client-stderr.log 的末尾）。
 */
export function attachStderrTail(error: unknown, stderrPath: string | null): LiveAdminError {
  if (error instanceof LiveAdminError) {
    if (error.stderrTail !== undefined || !stderrPath) return error
    return new LiveAdminError(error.code, error.message, error.exitCode, error.hint, stderrTail(stderrPath) ?? '')
  }
  const message = error instanceof Error ? error.message : String(error)
  return new LiveAdminError('INTERNAL_ERROR', message, 1, undefined, stderrPath ? stderrTail(stderrPath) ?? '' : '')
}

/** 失败结果统一从这里出（Plan 失败字段：ok、code、message、hint、stderrTail；stderrTail 空串也保留）。 */
export function toFailureResult(error: unknown): FailureResult {
  if (error instanceof LiveAdminError) {
    return {
      ok: false,
      code: error.code,
      message: error.message,
      ...(error.hint ? { hint: error.hint } : {}),
      ...(error.stderrTail !== undefined ? { stderrTail: error.stderrTail } : {}),
    }
  }
  return {
    ok: false,
    code: 'INTERNAL_ERROR',
    message: error instanceof Error ? error.message : String(error),
  }
}

async function main(): Promise<void> {
  try {
    // parseCliArgs 也在 try 里：用法错误同样是标准输出一个 JSON、退出码 2。
    const { command, options } = parseCliArgs(process.argv.slice(2))
    if (command === 'stop') {
      const result = await stopIsolatedClient(options as StopOptions)
      console.log(JSON.stringify(result, null, 2))
      process.exitCode = 0
      return
    }
    const result = await launchIsolatedClient(options as LaunchOptions)
    console.log(JSON.stringify(result, null, 2))
    process.exitCode = 0
  } catch (error) {
    const failure = toFailureResult(error)
    console.log(JSON.stringify(failure, null, 2))
    console.error(`${LOG_PREFIX} 失败 ${failure.code}：${failure.message}`)
    process.exitCode = error instanceof LiveAdminError ? error.exitCode : 1
  }
}

if (import.meta.main) await main()
