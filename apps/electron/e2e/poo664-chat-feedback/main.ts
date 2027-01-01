/**
 * poo664-chat-feedback journey — the REAL chat-feedback chain composed
 * in-process (poo664 deviation, recorded in the journey README): bun runs
 * this module directly (no Electron build), and the composition is the
 * production glue minus the GUI:
 *
 *   REAL MessagingGateway (owner gate → retry interception → front-desk
 *   seam → sendToSession → renderer → event fan-out) over a REAL
 *   FeishuChannelOrchestrator (BridgedAdapter with the REAL
 *   createFeishuReactionFeedback surface, row-state writes, recovery
 *   notice) against the connector store (REAL shared/storage) and the
 *   fake lark-cli fixture (POLO_TEST_LARK_CLI seam). Zero model calls: the
 *   "turn" is the harness emitting REAL gateway SessionEvents.
 *
 * Scenarios (one check block each, all into results-main.json):
 *   FEED-01  一条入站 → 一条 Typing create；回复送达后 delete 出现，
 *            且 send 先于 delete（撤表情严格在回复之后）。
 *   FEED-02  连发三条 → 三条 create；一次 complete → 三条 delete 一起消失。
 *   FEED-10  /help 与陌生人文本零 reactions 行；前台问句发出后 delete 已出现
 *           （问句即回应）。
 *   FEED-06/07/08  transient 两次 → 行 ready→reconnecting→ready→reconnecting
 *           →ready；恢复说明恰一条（10 分钟冷却不连发）。
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { platform, arch } from 'node:os'

const BUILD = process.env.POO664_BUILD_DIR!
const OUT = process.env.POO664_EVIDENCE_DIR!
const REPO = process.env.POO664_REPO_ROOT!
const platformKey = `${platform()}-${arch()}`

// ---- Environment pins (MUST precede the repo imports; isolated-lane rules). ----
process.env.POLO_AI_CONFIG_DIR = join(BUILD, 'config')
process.env.POLO_AI_RESOURCES_BASE = join(BUILD, 'resources-base')
process.env.POLO_TEST_LARK_CLI = join(BUILD, 'resources-base', 'resources', 'bin', platformKey, 'lark-cli')
process.env.POO664_CLI_LOG = join(BUILD, 'cli-calls.log')
process.env.POO664_LARK_SPOOL = join(BUILD, 'lark-spool.ndjson')
process.env.POO664_CONSUME_MODE = join(BUILD, 'lark-consume-mode')
process.env.POO664_LARK_STATE = join(BUILD, 'lark-auth-state')

const checks: Array<{ name: string; ok: boolean; detail?: string }> = []
const check = (name: string, ok: boolean, detail?: string): void => {
  checks.push({ name, ok, ...(detail !== undefined ? { detail } : {}) })
  console.log(`[${ok ? 'pass' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`)
}

mkdirSync(join(BUILD, 'resources-base', 'resources', 'bin', platformKey), { recursive: true })
const cliPath = join(BUILD, 'resources-base', 'resources', 'bin', platformKey, 'lark-cli')
copyFileSync(join(import.meta.dir, 'fixtures', 'lark-cli'), cliPath)
chmodSync(cliPath, 0o755)
writeFileSync(process.env.POO664_LARK_STATE, 'connected')

// ---- Repo imports (after the pins). ----
const { setupI18n, i18n } = await import(join(REPO, 'packages/shared/src/i18n/index.ts'))
setupI18n()
await i18n.changeLanguage('zh-Hans')
const { MessagingGateway } = await import(join(REPO, 'packages/messaging-gateway/src/index.ts'))
const { RPC_CHANNELS } = await import(join(REPO, 'packages/shared/src/protocol/index.ts'))
const { readConnectorInstances, upsertConnectorInstance } = await import(join(REPO, 'packages/shared/src/connectors/storage.ts'))
const {
  configureFeishuChannelOrchestrator,
  getFeishuChannelOrchestrator,
  resetFeishuChannelOrchestratorForTests,
} = await import('../../src/main/connectors/feishu-channel-orchestrator.ts')
const { getFeishuConnectorDriver } = await import('../../src/main/connectors/feishu-data-plane.ts')
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('@polo-ai/server-core/runtime/product-space-executions')

const ACCOUNT = 'acc-poo664'
const SPACE = 'space-poo664'
const WORKSPACE_ID = 'ws-poo664'
const OWNER_ID = 'ou_owner_test'
const SCOPE = { accountId: ACCOUNT, productSpaceId: SPACE }
const SOURCE_REF = 'worktree'

const CLI_LOG = process.env.POO664_CLI_LOG!
const SPOOL = process.env.POO664_LARK_SPOOL!
const CONSUME_MODE = process.env.POO664_CONSUME_MODE!
const cliLog = (): string => existsSync(CLI_LOG) ? readFileSync(CLI_LOG, 'utf-8') : ''
const resetLog = (): void => { try { rmSync(CLI_LOG) } catch { /* absent */ } }
const rowState = (): string | undefined =>
  readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'feishu')?.messaging?.state

async function eventually(checkFn: () => boolean, name: string, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let ok = false
    try { ok = checkFn() } catch { ok = false }
    if (ok) return true
    if (Date.now() > deadline) {
      check(name, false, `timeout; cli tail=${cliLog().split('\n').slice(-6).join(' | ')}; row=${rowState()}`)
      return false
    }
    await Bun.sleep(60)
  }
}

// ---------------------------------------------------------------------------
// The composition: registry double → REAL orchestrator; REAL gateway; REAL
// connector-channel deps surface (routeWithFrontDesk faked with the
// controller's exact semantics: replySent ⇔ reply sent, dispatched through).
// ---------------------------------------------------------------------------

const registeredAdapters: unknown[] = []
const registryDouble = {
  registerExternalAdapter: async (_ws: string, adapter: unknown) => {
    registeredAdapters.push(adapter)
    // The concrete registry initializes the adapter slot before wiring it
    // into the gateway — mirror that (BridgedAdapter.connected flips here).
    await (adapter as { initialize: (config: unknown) => Promise<void> }).initialize({})
    gateway.registerExternalAdapter(adapter as never)
  },
  unregisterExternalAdapter: async (ws: string, platform: string) => {
    await gateway.unregisterAdapter(platform as never)
  },
  restorePlatform: async () => {},
  getAdapterFor: (_ws: string, platform: string) => gateway.getAdapter(platform as never),
}

const sentByTurn: Array<{ sessionId: string; text: string }> = []
const fakeSessionManager = {
  sendMessage: async (...args: unknown[]) => {
    sentByTurn.push({ sessionId: String(args[0]), text: String(args[1] ?? '') })
  },
  getSession: async (id: string) => ({ id, name: 'S' }),
}

interface RouteCall { text: string; ctx: { onLanded?: (id: string) => void } }
let frontDeskMode: 'land' | 'ask' = 'land'
const routeCalls: RouteCall[] = []

const deps = {
  isManaged: () => true,
  getOwnerIds: async () => [OWNER_ID],
  redeemClaimCode: async () => false,
  resolveUnboundTarget: async () => 's-unbound',
  onOwnerMessageAccepted: () => {},
  async routeWithFrontDesk(_ws: string, _platform: string, msg: { text: string; channelId: string }, ctx: { onLanded?: (id: string) => void }) {
    routeCalls.push({ text: msg.text, ctx })
    if (frontDeskMode === 'ask') {
      // The CONTROLLER's contract: the ask text is delivered by the host
      // adapter; replySent=true; nothing dispatched (问句即回应).
      const adapter = gateway.getAdapter('lark')
      await adapter?.sendText(msg.channelId, '放到哪儿？')
      return { kind: 'replied', replySent: true, dispatched: false }
    }
    ctx.onLanded?.('s-main')
    return { kind: 'replied', landedSessionId: 's-main', dispatched: true }
  },
}

const gateway = new MessagingGateway({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sessionManager: fakeSessionManager as any,
  workspaceId: WORKSPACE_ID,
  storageDir: join(BUILD, 'messaging'),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  connectorChannel: deps as any,
})

// A stale 'reconnecting' row from a PREVIOUS process — the boot path must
// overwrite it and never speak.
upsertConnectorInstance(ACCOUNT, SPACE, {
  connectorId: 'feishu',
  status: 'connected',
  connectedAt: new Date().toISOString(),
  owner: { ids: [OWNER_ID], source: 'connect_identity', claimedAt: new Date().toISOString() },
  messaging: { state: 'reconnecting', firstInboundAt: new Date().toISOString() },
})

// The orchestrator's fence + store plumbing.
setRuntimeActiveProductSpace(SPACE, 'enterprise')
setRuntimeActiveProductSpaceAccount(ACCOUNT)

// The CHANGED push capture (the harness only needs it not to throw).
const fakeServer = { on: () => {}, handle: () => {}, push: () => {} }

configureFeishuChannelOrchestrator({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  server: fakeServer as any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registry: registryDouble as any,
  driver: getFeishuConnectorDriver(),
  enableMessaging: true,
  logger: { info: (m: string, meta?: unknown) => console.log('[orch]', m, JSON.stringify(meta ?? '')), warn: (m: string, meta?: unknown) => console.log('[orch:warn]', m, JSON.stringify(meta ?? '')), error: (m: string, meta?: unknown) => console.log('[orch:err]', m, JSON.stringify(meta ?? '')), child: () => ({ info: () => {}, warn: () => {}, error: () => {}, child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) }) },
})

const orchestrator = getFeishuChannelOrchestrator()

// The gateway's wireAdapter runs at start (registerAdapter before start only
// stores the slot — production boots the gateway before the channels come).
await gateway.start()

const dispatch = (event: Record<string, unknown>): void => {
  gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WORKSPACE_ID }, event as never)
}
const inbound = (messageId: string, text: string, senderId = OWNER_ID): void => {
  appendFileSync(SPOOL, `${JSON.stringify({
    message_id: messageId,
    sender_id: senderId,
    sender_type: 'user',
    chat_type: 'p2p',
    text,
    create_time: 1_700_000_000,
  })}\n`)
}
// Only the fixture's own `lark-cli reactions:` bookkeeping lines count (the
// generic `args:` line double-logs every invocation). im-send bodies carry
// newlines — match by substring, not line prefix.
const reactionLines = (): string[] => cliLog().split('\n').filter(l => l.startsWith('lark-cli reactions:'))
const creates = (): string[] => reactionLines().filter(l => l.includes('reactions create'))
const deletes = (): string[] => reactionLines().filter(l => l.includes('reactions delete'))
const sends = (): string[] => cliLog().split('\n').filter(l => l.includes('lark-cli im-send:'))
const recoveryNotices = (): string[] => sends().filter(l => l.includes(i18n.t('messaging.feedback.recovered').slice(0, 12)))

// ---------------------------------------------------------------------------
// Boot: the connected outcome starts the channel; the boot-ready stamp must
// overwrite the stale 'reconnecting' row WITHOUT a recovery notice.
// ---------------------------------------------------------------------------
writeFileSync(SPOOL, '')
await orchestrator.handleFeishuConnected(WORKSPACE_ID, SCOPE, {
  outcome: 'connected',
  owner: { ids: [OWNER_ID] },
  durationMs: 1,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any)

{
  const booted = await eventually(() => rowState() === 'ready', 'boot_ready_stamp')
  check('boot: row starting→ready (残留 reconnecting 被覆盖)', booted && rowState() === 'ready')
  check('boot: 恢复说明零条（启动路径不说话）', recoveryNotices().length === 0, `notices=${recoveryNotices().length}`)
}

// ---------------------------------------------------------------------------
// FEED-01 — one inbound → one Typing create; the reply send STRICTLY
// precedes the delete.
// ---------------------------------------------------------------------------
resetLog()
inbound('om-feed1', '帮我查一下运费')
{
  const created = await eventually(() => creates().length === 1, 'feed01_create')
  const createLine = creates()[0] ?? ''
  check('FEED-01: 入站后一条 create（Typing）', created && createLine.includes('Typing') && createLine.includes('om-feed1'), createLine.slice(0, 120))
  // POO-665: the create fires at ADMISSION (原始消息到达即贴表情) — the merge
  // window dispatches the route ~1s later. Wait for the landing BEFORE
  // feeding the reply event, or it fans out to zero targets.
  await eventually(() => gateway.deliveryRoutesFor('s-main').length === 1, 'feed01_routed')
  dispatch({ type: 'text_complete', sessionId: 's-main', text: '运费九折。', isIntermediate: false })
  dispatch({ type: 'complete', sessionId: 's-main' })
  const delivered = await eventually(() => sends().length >= 1, 'feed01_reply')
  const removed = await eventually(() => deletes().length >= 1, 'feed01_delete')
  const sendIdx = cliLog().split('\n').findIndex(l => l.startsWith('lark-cli im-send:'))
  const deleteIdx = cliLog().split('\n').findIndex(l => l.includes('reactions delete'))
  check('FEED-01: 回复送达后 delete 出现，且先送后撤', delivered && removed && sendIdx >= 0 && deleteIdx > sendIdx, `send=${sendIdx} delete=${deleteIdx}`)
}

// ---------------------------------------------------------------------------
// FEED-02 — 连发三条：三条 create；一次 complete → 三条 delete。
// ---------------------------------------------------------------------------
resetLog()
inbound('om-b1', '第一条')
await eventually(() => creates().length >= 1, 'feed02_c1')
inbound('om-b2', '第二条')
await eventually(() => creates().length >= 2, 'feed02_c2')
inbound('om-b3', '第三条')
await eventually(() => creates().length >= 3, 'feed02_c3')
{
  const threeBefore = creates().length === 3
  // POO-665: wait for the merged batch's landing (all three tokens bound)
  // before the settling complete — see FEED-01's note.
  await eventually(() => gateway.deliveryRoutesFor('s-main').length === 1, 'feed02_routed')
  dispatch({ type: 'complete', sessionId: 's-main' })
  const allGone = await eventually(() => deletes().length >= 3, 'feed02_deletes')
  // Each target's Typing removal uses its CACHED rid; the CrossMark sweep
  // adds one list-fallback delete per target (rid-listed) — the sweep that
  // FEED-02 asserts is the three CACHED-id deletes, one per message.
  const cachedIdDeletes = deletes().filter(l => !l.includes('rid-listed'))
  check('FEED-02: 三条入站三条 create，一次结算三条一起撤', threeBefore && allGone && cachedIdDeletes.length === 3, `creates=${creates().length} cachedDeletes=${cachedIdDeletes.length}`)
}

// ---------------------------------------------------------------------------
// FEED-10 — /help 与陌生人零 reactions；前台问句发出后 delete 已出现。
// ---------------------------------------------------------------------------
resetLog()
inbound('om-h', '/help')
await eventually(() => cliLog().includes('/help'), 'feed10_help_reply')
inbound('om-str', '你好，我是陌生人', 'ou_stranger_1')
await eventually(() => sends().length >= 2, 'feed10_stranger_reply')
{
  const reactionLines = cliLog().split('\n').filter(l => l.includes('reactions'))
  check('FEED-10: /help 与陌生人文本全程零 reactions 行', reactionLines.length === 0, `reactions=${reactionLines.length}`)

  // The front-desk ask: 问句即回应 — the marks clear AT the question.
  frontDeskMode = 'ask'
  inbound('om-ask', '帮我做份周报')
  const asked = await eventually(() => sends().some(l => l.includes('放到哪儿')), 'feed10_ask_sent')
  const cleared = await eventually(() => deletes().length >= 1, 'feed10_ask_delete')
  const askIdx = cliLog().split('\n').findIndex(l => l.includes('放到哪儿'))
  const askDeleteIdx = cliLog().split('\n').findIndex(l => l.includes('reactions delete'))
  check('FEED-10: 问句发出后 delete 已出现（问句即回应）', asked && cleared && askDeleteIdx > askIdx, `ask=${askIdx} delete=${askDeleteIdx}`)
  frontDeskMode = 'land'
}

// ---------------------------------------------------------------------------
// FEED-06/07/08 — two transient flaps: row ready→reconnecting→ready twice,
// the recovery notice EXACTLY once (10-minute cooldown).
// ---------------------------------------------------------------------------
resetLog()
writeFileSync(CONSUME_MODE, 'transient')
{
  const down1 = await eventually(() => rowState() === 'reconnecting', 'feed06_reconnecting')
  check('FEED-06: 瞬时退出 → 行 reconnecting（不装在线）', down1)
  rmSync(CONSUME_MODE)
  const up1 = await eventually(() => rowState() === 'ready', 'feed07_recovered')
  const noticed = await eventually(() => recoveryNotices().length >= 1, 'feed07_notice')
  check('FEED-07: 恢复后行回 ready，飞书收到一次恢复说明', up1 && noticed, `notices=${recoveryNotices().length}`)
}

writeFileSync(CONSUME_MODE, 'transient')
{
  const down2 = await eventually(() => rowState() === 'reconnecting', 'feed08_flap2')
  rmSync(CONSUME_MODE)
  const up2 = await eventually(() => rowState() === 'ready', 'feed08_ready2')
  await Bun.sleep(700)
  const total = recoveryNotices().length
  check('FEED-08: 冷却内第二次抖动不连发（说明恰好一条）', down2 && up2 && total === 1, `notices=${total}`)
}

// ---------------------------------------------------------------------------
// Results.
// ---------------------------------------------------------------------------
const failed = checks.filter(c => !c.ok)
writeFileSync(join(OUT, 'results-main.json'), JSON.stringify({
  sourceRef: SOURCE_REF,
  finishedAt: new Date().toISOString(),
  checks,
}, null, 2))
console.log(`[poo664-chat-feedback] main: ${checks.length - failed.length} passed, ${failed.length} failed`)
await orchestrator.stopAllChannels().catch(() => {})
resetFeishuChannelOrchestratorForTests()
process.exit(failed.length === 0 ? 0 : 1)
