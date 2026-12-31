/**
 * poo665-chat-smooth journey — the REAL chat chain composed in-process (the
 * poo664 recorded deviation applies here too: bun runs this module directly,
 * no Electron build; the composition is the production glue minus the GUI):
 *
 *   REAL MessagingGateway (owner gate → merge layer → enrichment → front-desk
 *   seam → sendToSession pipeline → renderer → fan-out) over a REAL
 *   FeishuChannelOrchestrator (BridgedAdapter with sendFile + the media port)
 *   and the REAL front-desk coordinator (兜底链 / 问句补充 / 'session' 落地)
 *   against the connector store and the fake lark-cli fixture. The judge is
 *   a scripted complete port (zero real model calls).
 *
 * Scenarios (results-main.json):
 *   CHAT-01  普通话零问句直接开工（front desk 判定续），来源行送达。
 *   CHAT-02  纠正「这是X项目的」→ B 项目新会话带前情 + 原会话「已转到」。
 *   CHAT-03  先图后字 → ONE 批（merged.messageIds 长度 2）、一次下载、
 *            会话只收一条含附件的 user 消息。
 *   CHAT-04  只图 → 配对窗后单独落地、归档回执送达。
 *   CHAT-05  附件进会话（sendMessage 第 3/4 参非空）。
 *   CHAT-06  deliverChatFileToSession → BridgedAdapter.sendFile → 假 CLI
 *            日志有 --file ./报告.xlsx 且 sha256 一致。
 *   CHAT-07  语音 → 一句 unsupportedVoice 文案、无会话；连发两条只回一句。
 *   CHAT-08  引用已留档出站 → quotedSessionId 命中、落地首行「引用了：」、
 *            mget 被调。
 *   CHAT-09  引用自己的图 → 下载两次（本条＋被引）、quote 角色不归档。
 *   CHAT-10  旧问句＋补话 → 合并文本入会话、问句清除。
 *   CHAT-11  窗外两句 → 同一会话（ROUTE-04 回归）。
 *   MERGE    斜杠/数字直通不进窗。
 */
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { platform, arch } from 'node:os'

const BUILD = process.env.POO665_BUILD_DIR!
const OUT = process.env.POO665_EVIDENCE_DIR!
const REPO = process.env.POO665_REPO_ROOT!
const platformKey = `${platform()}-${arch()}`

// ---- Environment pins (MUST precede the repo imports; isolated-lane rules). ----
process.env.POLO_AI_CONFIG_DIR = join(BUILD, 'config')
process.env.POLO_AI_RESOURCES_BASE = join(BUILD, 'resources-base')
process.env.POLO_TEST_LARK_CLI = join(BUILD, 'resources-base', 'resources', 'bin', platformKey, 'lark-cli')
process.env.POO665_CLI_LOG = join(BUILD, 'cli-calls.log')
process.env.POO665_LARK_SPOOL = join(BUILD, 'lark-spool.ndjson')
process.env.POO665_CONSUME_MODE = join(BUILD, 'lark-consume-mode')
process.env.POO665_LARK_STATE = join(BUILD, 'lark-auth-state')
process.env.POO665_FIXTURE_DIR = join(BUILD, 'fixtures')
process.env.POO665_MGET_JSON = join(BUILD, 'mget.json')
process.env.POO665_DOWNLOAD_MODE = join(BUILD, 'download-mode')

const checks: Array<{ name: string; ok: boolean; detail?: string }> = []
const check = (name: string, ok: boolean, detail?: string): void => {
  checks.push({ name, ok, ...(detail !== undefined ? { detail } : {}) })
  console.log(`[${ok ? 'pass' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`)
}

mkdirSync(join(BUILD, 'resources-base', 'resources', 'bin', platformKey), { recursive: true })
mkdirSync(process.env.POO665_FIXTURE_DIR, { recursive: true })
const cliPath = join(BUILD, 'resources-base', 'resources', 'bin', platformKey, 'lark-cli')
copyFileSync(join(import.meta.dir, 'fixtures', 'lark-cli'), cliPath)
chmodSync(cliPath, 0o755)
writeFileSync(process.env.POO665_LARK_STATE, 'connected')

// The media fixtures: a PNG (img_pair/img_own keys) and an xlsx payload.
const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
writeFileSync(join(process.env.POO665_FIXTURE_DIR, 'img_pair'), PNG_BYTES)
writeFileSync(join(process.env.POO665_FIXTURE_DIR, 'img_own'), PNG_BYTES)
const XLSX_BYTES = Buffer.from('PK\x03\x04 poo665 xlsx payload — 报告')
writeFileSync(join(process.env.POO665_FIXTURE_DIR, 'fixture.xlsx'), XLSX_BYTES)

// ---- Repo imports (after the pins). ----
const { setupI18n, i18n } = await import(join(REPO, 'packages/shared/src/i18n/index.ts'))
setupI18n()
await i18n.changeLanguage('zh-Hans')
const { MessagingGateway } = await import(join(REPO, 'packages/messaging-gateway/src/index.ts'))
const { OutboundLog } = await import(join(REPO, 'packages/messaging-gateway/src/index.ts'))
const { deliverChatFileToSession } = await import(join(REPO, 'packages/messaging-gateway/src/registry.ts'))
const { RPC_CHANNELS } = await import(join(REPO, 'packages/shared/src/protocol/index.ts'))
const { readConnectorInstances, upsertConnectorInstance } = await import(join(REPO, 'packages/shared/src/connectors/storage.ts'))
const {
  configureFeishuChannelOrchestrator,
  getFeishuChannelOrchestrator,
  resetFeishuChannelOrchestratorForTests,
} = await import('../../src/main/connectors/feishu-channel-orchestrator.ts')
const { getFeishuConnectorDriver } = await import('../../src/main/connectors/feishu-data-plane.ts')
const { createFrontDeskCoordinator } = await import(join(REPO, 'packages/server-core/src/messaging-front-desk/index.ts'))
const { isFrontDeskGesturePhrase } = await import(join(REPO, 'packages/server-core/src/messaging-front-desk/index.ts'))
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('@polo-ai/server-core/runtime/product-space-executions')

const ACCOUNT = 'acc-poo665'
const SPACE = 'space-poo665'
const WORKSPACE_ID = 'ws-poo665'
const OWNER_ID = 'ou_owner_test'
const SCOPE = { accountId: ACCOUNT, productSpaceId: SPACE }
const CHANNEL_KEY = `lark:${OWNER_ID}`
const SOURCE_REF = 'worktree'

const CLI_LOG = process.env.POO665_CLI_LOG!
const SPOOL = process.env.POO665_LARK_SPOOL!
const CONSUME_MODE = process.env.POO665_CONSUME_MODE!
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

const drain = async (): Promise<void> => { await Bun.sleep(100) }

// ---------------------------------------------------------------------------
// The fake session manager (the REAL pipeline consumes its seams).
// ---------------------------------------------------------------------------
interface FakeSession {
  id: string
  projectId: string | null
  title: string
  lastMessageAt: number
  processing: boolean
}
const sessions = new Map<string, FakeSession>()
sessions.set('s-main', { id: 's-main', projectId: 'proj-a', title: '主会话', lastMessageAt: 30, processing: false })
sessions.set('s-a1', { id: 's-a1', projectId: 'proj-a', title: '部署清单核对', lastMessageAt: 25, processing: false })
sessions.set('s-b1', { id: 's-b1', projectId: 'proj-b', title: '周报看板', lastMessageAt: 20, processing: false })

const sessionSends: Array<{ sessionId: string; text: string; fileAttachments?: unknown[]; storedAttachments?: unknown[] }> = []
const archiveCalls: Array<{ sessionId: string; name: string }> = []
let newSessionCounter = 0
const fakeSessionManager = {
  sendMessage: async (...args: unknown[]) => {
    sessionSends.push({
      sessionId: String(args[0]),
      text: String(args[1] ?? ''),
      ...(Array.isArray(args[2]) ? { fileAttachments: args[2] as unknown[] } : {}),
      ...(Array.isArray(args[3]) ? { storedAttachments: args[3] as unknown[] } : {}),
    })
  },
  getSession: async (id: string) => sessions.get(id) ?? null,
  ingestInboundChatAttachment: async (input: { sessionId: string; localPath: string; name: string; mimeType?: string }) => ({
    ok: true as const,
    fileAttachment: { type: 'document', path: input.localPath, name: input.name, mimeType: input.mimeType ?? 'application/octet-stream', size: 70, storedPath: input.localPath },
    storedAttachment: { id: `att-${Math.random().toString(36).slice(2, 8)}`, type: 'image', name: input.name, mimeType: input.mimeType ?? 'application/octet-stream', size: 70, storedPath: input.localPath },
  }),
  archiveSessionAttachment: async (input: { sessionId: string; name: string }) => {
    archiveCalls.push({ sessionId: input.sessionId, name: input.name })
    return { status: 'archived' as const, assetId: 'a1', version: 1, name: input.name, projectName: '部署上线' }
  },
}

// ---------------------------------------------------------------------------
// The REAL front desk over fake ports (the judge is scripted).
// ---------------------------------------------------------------------------
const frontDeskSends: Array<{ sessionId: string; message: string }> = []
const frontDeskNotices: Array<{ sessionId: string; message: string }> = []
const frontDeskState = {
  focus: null as { sessionId: string; projectId: string | null; at: number } | null,
  lastRoute: new Map<string, { sessionId: string; projectId: string | null; at: number }>(),
  pendingAsk: new Map<string, { options: Array<{ kind: 'new' | 'continue'; projectId: string; sessionId?: string; title?: string }>; originalText: string; expiresAt: number }>(),
}
const judgeAnswers: string[] = []
let judgeAnswerIndex = 0

const sessionPort = {
  listSpaceSessions: () =>
    [...sessions.values()].map(session => ({
      sessionId: session.id,
      projectId: session.projectId,
      title: session.title,
      lastMessageAt: session.lastMessageAt,
    })).sort((a, b) => b.lastMessageAt - a.lastMessageAt),
  getContext: (sessionId: string) => {
    const session = sessions.get(sessionId)
    return session ? { sessionId: session.id, projectId: session.projectId, title: session.title } : null
  },
  createSession: async ({ projectId }: { projectId: string }) => {
    newSessionCounter += 1
    const id = `s-new-${newSessionCounter}`
    sessions.set(id, { id, projectId, title: `新会话 ${newSessionCounter}`, lastMessageAt: Date.now(), processing: false })
    return { sessionId: id, title: `新会话 ${newSessionCounter}` }
  },
  sendMessage: async (sessionId: string, message: string) => {
    frontDeskSends.push({ sessionId, message })
    sessionSends.push({ sessionId, text: message })
  },
  cancelIfProcessing: async (sessionId: string) => {
    const session = sessions.get(sessionId)
    if (!session?.processing) return false
    session.processing = false
    return true
  },
  appendSessionNotice: async (sessionId: string, message: string) => {
    frontDeskNotices.push({ sessionId, message })
  },
  ensureSourceLabel: async () => {},
  defaultProjectId: () => null,
  recentDigest: (sessionId: string) => {
    const session = sessions.get(sessionId)
    return session ? `前情摘要：${session.title}` : null
  },
}
const frontDesk = createFrontDeskCoordinator({
  sessionPort,
  projectsPort: {
    listProjects: async () => [
      { projectId: 'proj-a', name: '部署上线' },
      { projectId: 'proj-b', name: '数据看板' },
    ],
  },
  complete: {
    complete: async () => {
      // Scripted answers shift-then-fallback: an exhausted script answers
      // with the journey's DEFAULT verdict (continue s-main) so one drifted
      // consume can never cascade into wrong-session landings downstream.
      const answer = judgeAnswers[judgeAnswerIndex]
      judgeAnswerIndex += 1
      return answer ?? JSON.stringify({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-main', confidence: 0.9 })
    },
  },
  stateStore: {
    getFocus: () => frontDeskState.focus,
    setFocus: (focus) => { frontDeskState.focus = focus },
    getPendingAsk: (key) => {
      const ask = frontDeskState.pendingAsk.get(key)
      return ask && ask.expiresAt > Date.now() ? ask : null
    },
    setPendingAsk: (key, ask) => { frontDeskState.pendingAsk.set(key, ask) },
    clearPendingAsk: (key) => { frontDeskState.pendingAsk.delete(key) },
    getLastRoute: (key) => frontDeskState.lastRoute.get(key) ?? null,
    setLastRoute: (key, route) => { frontDeskState.lastRoute.set(key, route) },
  },
  log: { decision: (entry) => console.log('[front-desk]', JSON.stringify(entry)) },
  getScope: () => ({ accountId: ACCOUNT, productSpaceId: SPACE }),
  getExcludedProjectIds: () => [],
  hasConnection: () => true,
})

// ---------------------------------------------------------------------------
// The composition: registry double → REAL orchestrator; REAL gateway with the
// merge windows shrunk (silence 300ms, pair 5s); the connector-channel deps
// mapping is the CONTROLLER'S exact semantics (664 r2 contract + 665 media).
// ---------------------------------------------------------------------------
const registryDouble = {
  registerExternalAdapter: async (_ws: string, adapter: unknown) => {
    await (adapter as { initialize: (config: unknown) => Promise<void> }).initialize({})
    gateway.registerExternalAdapter(adapter as never)
  },
  unregisterExternalAdapter: async (_ws: string, platform: string) => {
    await gateway.unregisterAdapter(platform as never)
  },
  restorePlatform: async () => {},
  getAdapterFor: (_ws: string, platform: string) => gateway.getAdapter(platform as never),
}

interface RouteCall { text: string; messageIds?: string[]; attachments?: number; quoteLine?: string }
const routeCalls: RouteCall[] = []

const deps = {
  isManaged: () => true,
  getOwnerIds: async () => [OWNER_ID],
  redeemClaimCode: async () => false,
  resolveUnboundTarget: async () => null,
  onOwnerMessageAccepted: () => {},
  getInboundMediaPort: () => orchestrator.mediaPortFor(WORKSPACE_ID, 'lark'),
  isMergeExempt: (text: string) => isFrontDeskGesturePhrase(text),
  async routeWithFrontDesk(_ws: string, _platform: string, msg: {
    text: string
    channelId: string
    threadId?: number
    attachments?: unknown[]
    quoteLine?: string
    attachmentNotes?: string[]
    merged?: { messageIds: string[] }
  }, ctx: { onLanded?: (id: string) => void; quotedSessionId?: string; pinnedSessionId?: string }) {
    routeCalls.push({
      text: msg.text,
      ...(msg.merged ? { messageIds: msg.merged.messageIds } : {}),
      ...(msg.attachments ? { attachments: msg.attachments.length } : {}),
      ...(msg.quoteLine ? { quoteLine: msg.quoteLine } : {}),
    })
    const decision = await frontDesk.routeMessage({
      sourceTag: 'feishu',
      channelKey: `lark:${msg.channelId}`,
      text: msg.text,
      ...(msg.attachments ? { attachments: msg.attachments as never } : {}),
      ...(msg.quoteLine ? { quoteLine: msg.quoteLine } : {}),
      ...(msg.attachmentNotes ? { attachmentNotes: msg.attachmentNotes as never } : {}),
      ctx,
    })
    if (decision.kind === 'replied') {
      if (decision.reply) {
        const adapter = gateway.getAdapter('lark')
        await adapter?.sendText(msg.channelId, decision.reply.text, {
          ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
        })
      }
      return {
        kind: 'replied',
        ...(decision.landedSessionId !== undefined ? { landedSessionId: decision.landedSessionId } : {}),
        ...(decision.dispatched !== undefined ? { dispatched: decision.dispatched } : {}),
        ...(decision.reply ? { replySent: true } : {}),
      }
    }
    if (decision.kind === 'passthrough') return { kind: 'passthrough' }
    if (decision.kind === 'unavailable') return { kind: 'unavailable' }
    // 'session' — the attachment-bearing landing: the ack goes out FIRST,
    // the gateway delivers text+media through its pipeline.
    if (decision.reply !== undefined) {
      const adapter = gateway.getAdapter('lark')
      await adapter?.sendText(msg.channelId, decision.reply, {
        ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
      })
    }
    return {
      kind: 'session',
      sessionId: decision.sessionId,
      ...(decision.pin !== undefined ? { pin: decision.pin } : {}),
      text: decision.text,
    }
  },
  getSessionSourceLine: async (sessionId: string) => {
    const context = sessionPort.getContext(sessionId)
    const projects: Record<string, string> = { 'proj-a': '部署上线', 'proj-b': '数据看板' }
    return context?.projectId ? { text: `${projects[context.projectId] ?? context.projectId} › ${context.title}` } : null
  },
}

// POO-665 CHAT-08 seed: an already-archived outbound line the journey quotes
// later. The gateway's OutboundLog loads ONCE at construction — the seed
// rides the file BEFORE the gateway exists.
new OutboundLog(join(BUILD, 'messaging')).record({
  platform: 'lark', messageId: 'srv-quote-target', sessionId: 's-main', at: Date.now(), textPrefix: '运费九折',
})

const gateway = new MessagingGateway({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sessionManager: fakeSessionManager as any,
  workspaceId: WORKSPACE_ID,
  storageDir: join(BUILD, 'messaging'),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  connectorChannel: deps as any,
  // Plan P2: the e2e pairing windows (夹具每秒轮询、图与文 1~3s 浮动).
  merge: { config: { silenceMs: 300, imagePairWaitMs: 5000 } },
})

// A stale 'reconnecting' row — the boot path overwrites it.
upsertConnectorInstance(ACCOUNT, SPACE, {
  connectorId: 'feishu',
  status: 'connected',
  connectedAt: new Date().toISOString(),
  owner: { ids: [OWNER_ID], source: 'connect_identity', claimedAt: new Date().toISOString() },
  messaging: { state: 'reconnecting', firstInboundAt: new Date().toISOString() },
})

setRuntimeActiveProductSpace(SPACE, 'enterprise')
setRuntimeActiveProductSpaceAccount(ACCOUNT)

const fakeServer = { on: () => {}, handle: () => {}, push: () => {} }
configureFeishuChannelOrchestrator({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  server: fakeServer as any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registry: registryDouble as any,
  driver: getFeishuConnectorDriver(),
  enableMessaging: true,
  logger: {
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => ({ info: () => {}, warn: () => {}, error: () => {}, child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) }),
  },
})
const orchestrator = getFeishuChannelOrchestrator()

await gateway.start()

const dispatch = (event: Record<string, unknown>): void => {
  gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WORKSPACE_ID }, event as never)
}
const inbound = (event: Record<string, unknown>): void => {
  appendFileSync(SPOOL, `${JSON.stringify({
    sender_type: 'user',
    chat_type: 'p2p',
    create_time: 1_700_000_000,
    ...event,
  })}\n`)
}
const inboundText = (messageId: string, text: string): void => {
  inbound({ message_id: messageId, sender_id: OWNER_ID, text, content: JSON.stringify({ text }) })
}
const downloads = (): string[] => cliLog().split('\n').filter(l => l.startsWith('lark-cli download:'))
const mgets = (): string[] => cliLog().split('\n').filter(l => l.startsWith('lark-cli mget:'))
const sends = (): string[] => cliLog().split('\n').filter(l => l.includes('lark-cli im-send:'))
const fileSends = (): string[] => cliLog().split('\n').filter(l => l.startsWith('lark-cli file-send:'))
const setMgetLibrary = (entries: Array<{ message_id: string; msg_type: string; content: string }>): void => {
  writeFileSync(process.env.POO665_MGET_JSON!, JSON.stringify({ ok: true, data: { items: entries } }))
}

// ---------------------------------------------------------------------------
// Boot.
// ---------------------------------------------------------------------------
writeFileSync(SPOOL, '')
await orchestrator.handleFeishuConnected(WORKSPACE_ID, SCOPE, {
  outcome: 'connected',
  owner: { ids: [OWNER_ID] },
  durationMs: 1,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any)
check('boot: 行 ready（通道起）', await eventually(() => rowState() === 'ready', 'boot_ready'))

// ---------------------------------------------------------------------------
// CHAT-01 — 普通话零问句直接开工；来源行送达。Judge: confident continue s-main.
// ---------------------------------------------------------------------------
resetLog()
judgeAnswers.push(JSON.stringify({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-main', confidence: 0.9 }))
inboundText('om-c1', '帮我把这张表整理成文档')
{
  const landed = await eventually(() => sessionSends.some(s => s.sessionId === 's-main' && s.text === '帮我把这张表整理成文档'), 'chat01_landed')
  check('CHAT-01: 普通话零问句直接落 s-main（判断续）', landed && frontDeskState.pendingAsk.size === 0, `pendingAsk=${frontDeskState.pendingAsk.size}`)
  check('CHAT-01: front desk 收到的不是 ask（决策零问句文案）', sends().every(l => !l.includes('放到哪儿')))
  // The turn replies — the source line rides the reply (renderer).
  dispatch({ type: 'text_complete', sessionId: 's-main', text: '表格整理好了。', isIntermediate: false })
  dispatch({ type: 'complete', sessionId: 's-main' })
  const sourceLine = await eventually(() => sends().some(l => l.includes('部署上线 ›')), 'chat01_source_line')
  check('CHAT-01: 回复带来源行（项目 › 会话）', sourceLine)
  await drain()
}

// ---------------------------------------------------------------------------
// CHAT-02 — 纠正「这是数据看板项目的」→ B 项目新会话带前情 + 原会话「已转到」。
// ---------------------------------------------------------------------------
resetLog()
sessions.get('s-main')!.processing = true
judgeAnswers.push(JSON.stringify({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-main', confidence: 0.9 }))
inboundText('om-c2a', '核对一下主会话的清单')
await eventually(() => sessionSends.some(s => s.sessionId === 's-main' && s.text === '核对一下主会话的清单'), 'chat02_first_landing')
// The correction phrase corrects the channel's LAST LANDING (s-main).
inboundText('om-c2b', '这是数据看板项目的')
{
  const corrected = await eventually(() => frontDeskNotices.some(n => n.message.includes('已转到 数据看板')), 'chat02_notice')
  const acked = await eventually(() => sends().some(l => l.includes('好，转到「数据看板」')), 'chat02_ack')
  const created = [...sessions.values()].find(s => s.id.startsWith('s-new-') && s.projectId === 'proj-b')
  const carried = created ? sessionSends.some(s => s.sessionId === created.id && s.text.includes('转自') && s.text.includes('这是数据看板项目的')) : false
  const cancelled = !sessions.get('s-main')!.processing
  check('CHAT-02: 纠正 → B 项目新会话带前情 + 原会话「已转到」+ 静默取消 + ack', corrected && acked && Boolean(created) && carried && cancelled, `created=${created?.id} ack=${acked} cancelled=${cancelled}`)
}

// ---------------------------------------------------------------------------
// CHAT-03 — 先图后字：ONE merged batch, ONE download, one attachment message.
// ---------------------------------------------------------------------------
resetLog()
const CHAT03_TEXT = '帮我把这张新表整理成文档'
judgeAnswers.push(JSON.stringify({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-main', confidence: 0.9 }))
inbound({
  message_id: 'om-p1', sender_id: OWNER_ID, message_type: 'image',
  text: '', content: JSON.stringify({ image_key: 'img_pair' }),
})
// 「图后 2s」＝观察到图事件已被消费（入窗）后再注入（spool 每 0.2s 轮询）。
await Bun.sleep(2000)
inboundText('om-p2', CHAT03_TEXT)
{
  // The batch dispatches 300ms after the text (silence window) — wait for
  // the ROUTE itself (one merged batch carrying BOTH ids).
  const batchReady = await eventually(() => {
    const batch = routeCalls.filter(r => r.text.includes(CHAT03_TEXT)).at(-1)
    return Boolean(batch?.messageIds && batch.messageIds.length === 2)
  }, 'chat03_batch')
  const batch = routeCalls.filter(r => r.text.includes(CHAT03_TEXT)).at(-1)
  check('CHAT-03: 图＋字 ONE 批（messageIds 长度 2）', batchReady && batch?.messageIds?.length === 2 && batch.messageIds.includes('om-p1') && batch.messageIds.includes('om-p2'), `ids=${JSON.stringify(batch?.messageIds)}`)
  const landed = await eventually(() => sessionSends.some(s => s.sessionId === 's-main' && s.text.includes(CHAT03_TEXT)), 'chat03_landed')
  const attachmentSends = sessionSends.filter(s => s.text.includes(CHAT03_TEXT))
  const withMedia = attachmentSends.find(s => (s.fileAttachments?.length ?? 0) > 0)
  check('CHAT-03: 下载 CLI 恰一次（本图的键）', downloads().length === 1 && downloads()[0]!.includes('img_pair'), `downloads=${downloads().length}`)
  check('CHAT-03/05: 会话只收一条 user 消息且第 3/4 参非空（附件进会话）', Boolean(landed && withMedia) && (withMedia?.storedAttachments?.length ?? 0) > 0, `sends=${attachmentSends.length}`)
  dispatch({ type: 'complete', sessionId: 's-main' })
  await drain()
}

// ---------------------------------------------------------------------------
// CHAT-04 — 只图：配对窗后单独落地 + 归档回执送达。
// ---------------------------------------------------------------------------
resetLog()
judgeAnswers.push(JSON.stringify({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-main', confidence: 0.9 }))
inbound({
  message_id: 'om-p3', sender_id: OWNER_ID, message_type: 'image',
  text: '', content: JSON.stringify({ image_key: 'img_own' }),
})
{
  const landed = await eventually(() => sessionSends.some(s => s.sessionId === 's-main' && (s.fileAttachments?.length ?? 0) > 0 && s.text === ''), 'chat04_landed', 20_000)
  check('CHAT-04: 只图（无字）→ 配对窗后单独落地（空文本＋附件）', landed, `tail=${JSON.stringify(sessionSends.slice(-3))}`)
  const receipt = await eventually(() => sends().some(l => l.includes('已归档到项目')), 'chat04_receipt')
  check('CHAT-04: 归档回执送达（已归档到项目…）', receipt)
  // NOTE: no complete here — the s-main delivery route must stay alive for
  // CHAT-06's send_chat_file (the route is what makes the tool reachable).
}

// ---------------------------------------------------------------------------
// CHAT-06 — deliverChatFileToSession → BridgedAdapter.sendFile → 假 CLI
// `--file ./报告.xlsx`，sha256 与原字节一致。
// ---------------------------------------------------------------------------
resetLog()
{
  const xlsxPath = join(BUILD, 'fixtures', 'fixture.xlsx')
  writeFileSync(process.env.POO665_DOWNLOAD_MODE!, 'never')
  const result = await deliverChatFileToSession({
    gateway,
    workspaceId: WORKSPACE_ID,
    sessionId: 's-main',
    input: { realPath: xlsxPath, size: XLSX_BYTES.length, name: '报告.xlsx', caption: '给你' },
    log: { info: () => {}, warn: () => {}, error: () => {}, child: () => ({ info: () => {}, warn: () => {}, error: () => {}, child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) }) },
  })
  const logged = fileSends().find(l => l.includes('报告.xlsx'))
  const expectedSha = createHash('sha256').update(XLSX_BYTES).digest('hex')
  const shaOk = Boolean(logged?.includes(`sha256=${expectedSha}`))
  check('CHAT-06: send_chat_file 经投递路由送达（--file ./报告.xlsx + sha256 一致）', result.ok && Boolean(logged) && shaOk, `result=${JSON.stringify(result)} log=${logged?.slice(0, 120) ?? 'none'}`)
}

// ---------------------------------------------------------------------------
// CHAT-07 — 语音：一句 unsupportedVoice 文案、无会话；连发两条只回一句。
// ---------------------------------------------------------------------------
resetLog()
const sessionSendsBeforeVoice = sessionSends.length
inbound({
  message_id: 'om-v1', sender_id: OWNER_ID, message_type: 'audio',
  text: '', content: '{}',
})
{
  const answered = await eventually(() => sends().some(l => l.includes('语音我还没法听')), 'chat07_sentence')
  await Bun.sleep(600)
  const sentenceCount = sends().filter(l => l.includes('语音我还没法听')).length
  const routedToSession = sessionSends.slice(sessionSendsBeforeVoice).some(s => s.text !== '' && !s.text.includes('归档'))
  check('CHAT-07: 语音 → 一句如实说明（无会话派发）', answered && sentenceCount === 1 && !routedToSession, `sentences=${sentenceCount}`)

  // 连发两条语音 → ONE merged batch → still ONE sentence.
  const before = sends().filter(l => l.includes('语音我还没法听')).length
  inbound({ message_id: 'om-v2', sender_id: OWNER_ID, message_type: 'audio', text: '', content: '{}' })
  await Bun.sleep(60)
  inbound({ message_id: 'om-v3', sender_id: OWNER_ID, message_type: 'audio', text: '', content: '{}' })
  await eventually(() => sends().filter(l => l.includes('语音我还没法听')).length > before, 'chat07_second')
  await Bun.sleep(600)
  const total = sends().filter(l => l.includes('语音我还没法听')).length
  check('CHAT-07: 连发两条语音只回一句（合并后每批一句）', total === before + 1, `total=${total}`)
}

// ---------------------------------------------------------------------------
// CHAT-08 — 引用已留档出站：quotedSessionId 命中、落地首行「引用了：」、mget 被调。
// ---------------------------------------------------------------------------
resetLog()
setMgetLibrary([
  { message_id: 'srv-quote-target', msg_type: 'text', content: JSON.stringify({ text: '运费九折，明天生效。' }) },
])
inbound({ message_id: 'om-q1', sender_id: OWNER_ID, text: '这个展开说说', content: JSON.stringify({ text: '这个展开说说' }), reply_to: 'srv-quote-target' })
{
  const quoted = await eventually(() => mgets().some(l => l.includes('srv-quote-target')), 'chat08_mget')
  const landed = await eventually(() => frontDeskSends.some(s => s.message.startsWith('引用了：')), 'chat08_landed')
  const message = frontDeskSends.find(s => s.message.startsWith('引用了：'))
  check('CHAT-08: 引用出站 → mget 被调 + 落地首行「引用了：」+ 续原会话', quoted && landed && message?.sessionId === 's-main', `msg=${message?.message.slice(0, 40) ?? 'none'}`)
}

// ---------------------------------------------------------------------------
// CHAT-09 — 引用自己的图：下载两次（本条＋被引）、quote 角色不归档。
// ---------------------------------------------------------------------------
resetLog()
setMgetLibrary([
  { message_id: 'om-p1', msg_type: 'image', content: JSON.stringify({ image_key: 'img_pair' }) },
])
const archiveCountBefore = archiveCalls.length
const downloadsBefore = downloads().length
judgeAnswers.push(JSON.stringify({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-main', confidence: 0.9 }))
// Real Feishu shapes: the image rides its OWN message; the caption is a
// SEPARATE text message quoting the earlier image — the two MERGE into one
// batch (先图后字).
inbound({
  message_id: 'om-q2', sender_id: OWNER_ID, message_type: 'image',
  text: '', content: JSON.stringify({ image_key: 'img_own' }),
})
await Bun.sleep(1500)
inbound({
  message_id: 'om-q3', sender_id: OWNER_ID, message_type: 'text',
  text: '补充说明', content: JSON.stringify({ text: '补充说明' }),
  reply_to: 'om-p1',
})
{
  const landed = await eventually(() => sessionSends.some(s => s.text.includes('补充说明')), 'chat09_landed', 20_000)
  const twoDownloads = downloads().length - downloadsBefore === 2
  // The QUOTE attachment must NOT re-archive (首次到达已归档): the archive
  // count grew by EXACTLY ONE (the message's OWN image; the quote-processed
  // img_pair was already archived at its first arrival in CHAT-03).
  check('CHAT-09: 引用自己的图 → 下载两次（本条 img_own＋被引 img_pair）', Boolean(landed) && twoDownloads, `delta=${downloads().length - downloadsBefore} tail=${JSON.stringify(sessionSends.slice(-3))}`)
  check('CHAT-09: quote 角色不归档（archive 恰 +1：只归本条自己的图）', archiveCalls.length - archiveCountBefore === 1, `archiveDelta=${archiveCalls.length - archiveCountBefore}`)
  check('CHAT-09: 落地含引用前置行＋补充说明（AI 看得到原话/原图）',
    sessionSends.some(s => s.text.includes('引用了：一张图片') && s.text.includes('补充说明')))
  dispatch({ type: 'complete', sessionId: 's-main' })
  await drain()
}

// ---------------------------------------------------------------------------
// CHAT-10 — 旧问句＋补话 → 合并文本入会话、问句清除。
// ---------------------------------------------------------------------------
resetLog()
frontDeskState.pendingAsk.set(CHANNEL_KEY, {
  options: [
    { kind: 'continue', projectId: 'proj-a', sessionId: 's-a1', title: '部署清单核对' },
    { kind: 'new', projectId: 'proj-b' },
  ],
  originalText: '帮我写个方案',
  expiresAt: Date.now() + 10 * 60 * 1000,
})
judgeAnswers.push(JSON.stringify({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-a1', confidence: 0.9 }))
inboundText('om-s1', '就用部署上线项目写方案吧')
{
  const merged = await eventually(() => sessionSends.some(s => s.text === '帮我写个方案\n就用部署上线项目写方案吧'), 'chat10_merged')
  check('CHAT-10: 旧问句＋补话 → 合并文本落会话（不问第二遍、前一条不丢）', merged)
  check('CHAT-10: 问句已清除', !frontDeskState.pendingAsk.has(CHANNEL_KEY))
  // 之后的裸数字不劫持：no pendingAsk → the '2' routes as an ORDINARY message
  // (the deferred original is NOT re-sent; the '2' itself lands somewhere).
  judgeAnswers.push(JSON.stringify({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-main', confidence: 0.9 }))
  const originalSends = sessionSends.filter(s => s.text.includes('帮我写个方案')).length
  inboundText('om-s2', '2')
  await eventually(() => sessionSends.some(s => s.text === '2'), 'chat10_number')
  check('CHAT-10: 之后的裸数字不劫持（普通消息派发、原话不重发）',
    sessionSends.some(s => s.text === '2')
    && sessionSends.filter(s => s.text.includes('帮我写个方案')).length === originalSends)
}

// ---------------------------------------------------------------------------
// CHAT-11 — 窗外两句（>1s 间隔）→ 同一会话（ROUTE-04 回归）。
// ---------------------------------------------------------------------------
resetLog()
judgeAnswers.push(JSON.stringify({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-main', confidence: 0.9 }))
judgeAnswers.push(JSON.stringify({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-main', confidence: 0.9 }))
inboundText('om-d1', '重点是国际快递')
await eventually(() => sessionSends.some(s => s.text === '重点是国际快递'), 'chat11_first')
await Bun.sleep(1600)
inboundText('om-d2', '那帮我把这段加进周报')
await eventually(() => sessionSends.some(s => s.text === '那帮我把这段加进周报'), 'chat11_second')
{
  const target = (id: string): string | undefined => sessionSends.find(s => s.text === id)?.sessionId
  check('CHAT-11: 窗外两句进同一会话（不重新判断落点漂移）', target('重点是国际快递') === 's-main' && target('那帮我把这段加进周报') === 's-main', `targets=${target('重点是国际快递')}/${target('那帮我把这段加进周报')}`)
}

// ---------------------------------------------------------------------------
// MERGE — 斜杠/数字直通不进窗（immediate dispatch, no merge delay).
// ---------------------------------------------------------------------------
resetLog()
inboundText('om-x1', '/help')
{
  // The help body spans log lines (newlines) — match the LOG text itself.
  const help = await eventually(() => cliLog().includes('/unbind — disconnect this chat'), 'merge_slash')
  check('MERGE: 斜杠直通（立即派发，不进合并窗）', help)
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
console.log(`[poo665-chat-smooth] main: ${checks.length - failed.length} passed, ${failed.length} failed`)
await orchestrator.stopAllChannels().catch(() => {})
resetFeishuChannelOrchestratorForTests()
process.exit(failed.length === 0 ? 0 : 1)
