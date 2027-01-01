/**
 * POO-514 V6 — the front desk's main orchestration.
 *
 * 规则层先行不调模型（斜杠放行 / 挂起问句数字回答 / 高置信手势 / 项目名精确
 * 匹配）→ judge（快判→升级）→ 决定 → 落会话（createSession / 续会话 +
 * sendMessage invocationSource 'messaging'）→ 更新 focus / lastRoute →
 * ensureSourceLabel 打标（未抑制）→ 返回 decision.
 *
 * POO-665: 判断不出项目不再问（Q7-A 修订 POO-514）—— 兜底链
 * 「点名 > 最近在聊 > 默认项目」直接开工；旧版问句挂起期用户补的话并入原
 * 消息重新判断（CHAT-10，不问第二遍）；带附件的落地返回 'session' 决策由
 * 网关管线送达（前台端口不传附件）。问句机制只为「最近聊了什么」保留。
 *
 * 易错六处 (1–3):
 *  - 判断不落会话: the judge sees candidates + focus, never a session;
 *  - 问句由前台层直发 → 返回结构让网关发: every user-visible sentence rides
 *    the returned decision's `reply`; this module never touches an adapter;
 *  - 换项目不走分支: a correction ALWAYS createSession()s in the target
 *    project — never a branch of the original session.
 *
 * 判断日志 front_desk_decision{tier,decision,confidence,projectId,sessionId,ms}
 * rides the injected log — the tests assert the tier/decision ordering.
 */
import {
  askOptionContinue,
  buildListBody,
  composeLandingText,
  continuePickAck,
  correctedAck,
  LIST_EMPTY,
  movedNotice,
  sourceLineText,
} from './copy.ts'
import type { FrontDeskRouteContext } from '@polo-ai/messaging-gateway'
import { isSlashCommand, isSwitchProjectPhrase, matchGesture, matchNumberReply, matchProjectNameReply, type FrontDeskGestureMatch } from './gestures.ts'
import { runJudge } from './judge.ts'
import { loadProjectCandidates } from './project-cards.ts'
import { recentSessionsForFrontDesk } from './recent-sessions.ts'
import type {
  FrontDeskAskOption,
  FrontDeskCompletePort,
  FrontDeskCoordinator,
  FrontDeskDecision,
  FrontDeskDecisionLog,
  FrontDeskProjectsPort,
  FrontDeskProjectCard,
  FrontDeskRouteInput,
  FrontDeskScope,
  FrontDeskSessionPort,
  FrontDeskSessionSummary,
  FrontDeskStateStore,
} from './types.ts'

export interface FrontDeskCoordinatorDeps {
  sessionPort: FrontDeskSessionPort
  projectsPort: FrontDeskProjectsPort
  complete: FrontDeskCompletePort
  stateStore: FrontDeskStateStore
  log: FrontDeskDecisionLog
  /** The runtime fence; null = 非活动空间 → unavailable. */
  getScope: () => FrontDeskScope | null
  /** frontDeskExcludedProjects of the scope (preferences). */
  getExcludedProjectIds: (scope: FrontDeskScope) => string[]
  /** false = no usable LLM connection → the judge asks without calling. */
  hasConnection?: () => boolean
}

const NUMBERED_MAX = 5

function normalizeName(value: string): string {
  return value.trim().toLowerCase()
}

/**
 * POO-665 兜底链第 1 步的谓词: the project's normalized name (≥2 chars)
 * appears inside the normalized message text. A 2-char LATIN name (「AI」)
 * additionally requires word boundaries — a substring of a longer word
 * must not count as a mention.
 */
function nameAppearsInText(name: string, text: string): boolean {
  if (name.length < 2) return false
  const at = text.indexOf(name)
  if (at === -1) return false
  if (/^[a-z0-9]{2}$/.test(name)) {
    const before = at > 0 ? text[at - 1]! : ''
    const after = at + name.length < text.length ? text[at + name.length]! : ''
    const isWordChar = (ch: string) => /[a-z0-9]/.test(ch)
    if (isWordChar(before) || isWordChar(after)) return false
  }
  return true
}

export function createFrontDeskCoordinator(deps: FrontDeskCoordinatorDeps): FrontDeskCoordinator {
  const startedAt = (): number => Date.now()
  const log = deps.log

  /** The candidate snapshot for one message: cards + continue sessions. */
  async function snapshotCandidates(scope: FrontDeskScope) {
    const projects = await deps.projectsPort.listProjects()
    if (projects === null) return null
    const excluded = deps.getExcludedProjectIds(scope)
    const candidates = loadProjectCandidates({
      projects,
      excludedProjectIds: excluded,
      stateStore: deps.stateStore,
      sessionPort: deps.sessionPort,
    })
    const visible = new Set(candidates.cards.map(card => card.projectId))
    return { candidates, visible }
  }

  /** 落会话后的三件事: focus + lastRoute + 来源标签（未抑制才打）. */
  async function settleLanded(
    sessionId: string,
    projectId: string | null,
    sourceTag: string,
    channelKey: string,
  ): Promise<void> {
    const now = Date.now()
    deps.stateStore.setFocus({ sessionId, projectId, at: now })
    deps.stateStore.setLastRoute(channelKey, { sessionId, projectId, at: now })
    try {
      await deps.sessionPort.ensureSourceLabel(sessionId, sourceTag)
    } catch {
      // The stamp is best-effort (the suppression check makes it a no-op).
    }
  }

  /** Build the recent list's numbered options (continue-only, NUMBERED_MAX cap). */
  function buildListOptions(recent: readonly FrontDeskSessionSummary[]): FrontDeskAskOption[] {
    return recent
      .filter((session): session is FrontDeskSessionSummary & { projectId: string } => session.projectId !== null)
      .map(session => ({
        kind: 'continue' as const,
        projectId: session.projectId,
        sessionId: session.sessionId,
        ...(session.title !== undefined ? { title: session.title } : {}),
    }))
  }

  /** 不沾消息的落点链: 默认项目标记 → 最近在用 → 都无 = null. */
  function fallbackProjectId(
    cards: readonly FrontDeskProjectCard[],
    continueOf: Map<string, FrontDeskSessionSummary | null>,
  ): string | null {
    const fallback = deps.sessionPort.defaultProjectId()
    if (fallback && cards.some(card => card.projectId === fallback)) return fallback
    // 最近在用: the most recent project session's project.
    const recent = deps.sessionPort.listSpaceSessions().find(session => session.projectId !== null && continueOf.has(session.projectId))
    return recent?.projectId ?? null
  }

  return {
    async routeMessage(input: FrontDeskRouteInput): Promise<FrontDeskDecision> {
      const t0 = startedAt()
      const ms = (): number => Date.now() - t0
      const logDecision = (
        tier: string,
        decision: string,
        extra: {
          confidence?: number
          projectId?: string
          sessionId?: string
          /** R2 B5 (ROUTE-10): per-tier call detail — tier, duration, outcome, failure reason. */
          judgeCalls?: Array<{ tier: string; ms: number; ok: boolean; reason?: string }>
        } = {},
      ): void => {
        log.decision({ tier, decision, ms: ms(), ...extra })
      }

      /** The landing id across the decision kinds (log + assertions). */
      const landedIdOf = (decision: FrontDeskDecision): string | undefined =>
        decision.kind === 'session'
          ? decision.sessionId
          : decision.kind === 'replied'
            ? decision.landedSessionId
            : undefined

      // 0. 非活动空间一律 unavailable.
      const scope = deps.getScope()
      if (!scope) {
        logDecision('scope', 'unavailable')
        return { kind: 'unavailable' }
      }

      // 1. 斜杠命令 → 让行（legacy chain owns them）.
      if (isSlashCommand(input.text)) {
        logDecision('rules', 'passthrough')
        return { kind: 'passthrough' }
      }

      const snapshot = await snapshotCandidates(scope)
      if (!snapshot) {
        logDecision('scope', 'unavailable')
        return { kind: 'unavailable' }
      }
      const { candidates, visible } = snapshot
      // POO-516 修复轮（P1-10 B5）: the focus/pinned shortcuts must respect
      // the 「不让前台看」 exclusions — the judge already only sees visible
      // candidates; the gesture layer bypassing them re-admitted an excluded
      // project through the focus backdoor.
      const excluded = new Set(deps.getExcludedProjectIds(scope))
      const usableProject = (projectId: string | null | undefined): string | undefined =>
        typeof projectId === 'string' && !excluded.has(projectId) ? projectId : undefined

      // POO-665: the batch's media face. Non-empty ⇒ every landing returns
      // the 'session' decision (the gateway pipeline carries the media; the
      // port path would drop it). The landing text is ONE composition:
      // quoteLine first, the (possibly supplemented) words, notes last.
      const hasAttachments = (input.attachments?.length ?? 0) > 0
      const landingOf = (text: string): string =>
        composeLandingText({
          ...(input.quoteLine !== undefined ? { quoteLine: input.quoteLine } : {}),
          text,
          ...(input.attachmentNotes !== undefined ? { attachmentNotes: input.attachmentNotes } : {}),
        })

      /** 续一个已有会话（onLanded 先于派发; media → 'session' 决策）. */
      async function deliverContinue(sessionId: string, projectId: string | null, text: string, reply?: string): Promise<FrontDeskDecision> {
        input.ctx.onLanded?.(sessionId)
        if (hasAttachments) {
          // POO-665: 决策前 settle（P2 — the gateway delivers the text+media
          // AFTER this decision returns; focus/lastRoute must already be
          // written for the NEXT message's 最近在聊/纠正 to resolve).
          await settleLanded(sessionId, projectId, input.sourceTag, input.channelKey)
          return { kind: 'session', sessionId, text: landingOf(text), ...(reply ? { reply } : {}) }
        }
        const landing = landingOf(text)
        if (landing.trim().length > 0) {
          await deps.sessionPort.sendMessage(sessionId, landing)
        }
        await settleLanded(sessionId, projectId, input.sourceTag, input.channelKey)
        return {
          kind: 'replied',
          landedSessionId: sessionId,
          dispatched: landing.trim().length > 0,
          ...(reply ? { reply: { text: reply } } : {}),
        }
      }

      /** 新开会话 + 首条. Media batch → createSession + 'session' 决策. */
      async function deliverNew(projectId: string, text: string, reply?: string): Promise<FrontDeskDecision> {
        const created = await deps.sessionPort.createSession({ projectId })
        const landing = landingOf(text)
        // POO-666 U8 立证修复（2027-01-01 run1b 真机实证）: the TEXT path had the
        // same POO-578 缺口③ race the attachments path already fixed — the route
        // registered only when this decision RETURNED (gateway post-decision),
        // while sendMessage dispatches the turn IMMEDIATELY; a fast turn's
        // text_complete/complete fanned out with ZERO delivery targets and the
        // first reply of a brand-new chat vanished silently (①A guidance no-oped
        // too: lastChatOrigins is written by the same late registration).
        // onLanded BEFORE the dispatch mirrors deliverContinue/attachments.
        input.ctx.onLanded?.(created.sessionId)
        if (hasAttachments) {
          // POO-578 真机缺口③: the route exists BEFORE the delivery — the
          // gateway's sendToSession runs after this decision returns.
          // （onLanded 已在上方统一先于派发调用；此处不再重复。）
          await settleLanded(created.sessionId, projectId, input.sourceTag, input.channelKey)
          return { kind: 'session', sessionId: created.sessionId, text: landing, ...(reply ? { reply } : {}) }
        }
        // POO-516 修复轮（P1-10 B6）: an EMPTY first message creates the
        // session WITHOUT a fake user prompt (手势字面量不做首条).
        const dispatched = landing.trim().length > 0
        if (dispatched) {
          await deps.sessionPort.sendMessage(created.sessionId, landing)
        }
        await settleLanded(created.sessionId, projectId, input.sourceTag, input.channelKey)
        return {
          kind: 'replied',
          landedSessionId: created.sessionId,
          dispatched,
          ...(reply ? { reply: { text: reply } } : {}),
        }
      }

      // The ROUTED text: the supplement path (CHAT-10) may PREPEND the old
      // ask's deferred original — gestures still match `input.text` alone,
      // ctx/judge/landings see the merged text.
      let text = input.text

      // 2. 挂起问句的回答 (10 分钟内有效): 数字，或问句尾行承诺的项目名.
      const pendingAsk = deps.stateStore.getPendingAsk(input.channelKey)
      if (pendingAsk) {
        const picked = matchNumberReply(input.text, pendingAsk.options)
          ?? matchProjectNameReply(input.text, pendingAsk.options, candidates.cards)
        if (picked) {
          deps.stateStore.clearPendingAsk(input.channelKey)
          if (picked.kind === 'continue' && picked.sessionId) {
            // POO-516 修复轮（P1-10 B3）: a LIST pick carries NO deferred
            // text — the pick moves the focus only.
            const deferred = pendingAsk.originalText.trim()
            const decision = await deliverContinue(picked.sessionId, picked.projectId, deferred)
            logDecision('rules', 'session', { projectId: picked.projectId, sessionId: picked.sessionId })
            // POO-664 r2: dispatched rides the deliver truth table (数字续
            // with deferred text → true; 列表选编号 → false + pick ack).
            if (deferred === '') {
              return {
                kind: 'replied',
                reply: { text: continuePickAck(picked.title ?? '') },
                landedSessionId: picked.sessionId,
                dispatched: false,
              }
            }
            return decision
          }
          const decision = await deliverNew(picked.projectId, pendingAsk.originalText)
          logDecision('rules', 'session', { projectId: picked.projectId, sessionId: 'sessionId' in decision ? decision.sessionId : undefined })
          // POO-664 r2: dispatched ⇔ the ask carried text.
          return decision
        }
        // POO-516 修复轮（P1-10 B2）+ POO-665 (CHAT-10): the reply was NOT
        // an answer — the ask is consumed. An ask with a DEFERRED ORIGINAL
        // treats the new sentence as a SUPPLEMENT: the merged text continues
        // through ctx/judge/landings (不问第二遍、前一条不丢). A LIST ask
        // (originalText '') is simply invalidated.
        deps.stateStore.clearPendingAsk(input.channelKey)
        if (pendingAsk.originalText.trim().length > 0) {
          text = `${pendingAsk.originalText.trim()}\n${input.text}`
          logDecision('rules', 'ask-supplemented')
        } else {
          logDecision('rules', 'ask-invalidated')
        }
      }

      // 3. 高置信手势 / 项目名精确匹配 (rules layer — no model). Matching
      // sees `input.text` ONLY — the merged supplement / quoteLine / notes
      // never poison the gesture patterns (易错 ③).
      const gesture = matchGesture(input.text, candidates.cards)
      if (gesture) {
        switch (gesture.kind) {
          case 'list-recent': {
            const recent = recentSessionsForFrontDesk({
              sessions: deps.sessionPort.listSpaceSessions(),
              visibleProjectIds: visible,
            })
            if (recent.length === 0) {
              logDecision('rules', 'replied')
              // POO-664 r2: a pure reply — nothing dispatched.
              return { kind: 'replied', reply: { text: LIST_EMPTY }, dispatched: false }
            }
            // The list doubles as a numbered ask (continue-only): picking a
            // number moves the conversation's focus to that session — the
            // NEXT substantive message routes there via the focus-aware judge.
            const options = buildListOptions(recent)
            deps.stateStore.setPendingAsk(input.channelKey, {
              options,
              // The list selection carries no deferred original message.
              originalText: '',
              expiresAt: Date.now(),
            })
            const labels = options.map((option) => {
              const card = candidates.cards.find(candidate => candidate.projectId === option.projectId)
              return askOptionContinue(card?.name ?? option.projectId, option.title ?? '')
            })
            logDecision('rules', 'replied')
            // POO-664 r2: a pure reply — nothing dispatched.
            return { kind: 'replied', reply: { text: buildListBody(labels) }, dispatched: false }
          }
          case 'new-one': {
            // 新开一个: the pinned/focus/default project, in that order.
            // P1-10 B5: excluded projects don't qualify.
            const pinnedContext = input.ctx.pinnedSessionId ? deps.sessionPort.getContext(input.ctx.pinnedSessionId) : null
            const targetProjectId = usableProject(pinnedContext?.projectId)
              ?? usableProject(deps.stateStore.getFocus()?.projectId)
              ?? fallbackProjectId(candidates.cards, candidates.continueOf)
            if (!targetProjectId) {
              logDecision('rules', 'unavailable')
              return { kind: 'unavailable' }
            }
            // The gesture literal is NEVER the first message (P1-10 B6) —
            // the session starts empty (a CHAT-10 merged text does not ride a
            // 新开 gesture; the baseline discipline wins).
            const decision = await deliverNew(targetProjectId, '')
            logDecision('rules', 'session', { projectId: targetProjectId, sessionId: landedIdOf(decision) })
            // POO-664 r2: empty first message → dispatched=false (P1 ROOT
            // CAUSE — must stay honest).
            return decision
          }
          case 'new-topic': {
            // 换个话题: a fresh session in the CURRENT project (focus/pinned).
            // P1-10 B5: an excluded current project doesn't qualify — fall to
            // the judge (the judge only sees visible candidates).
            const pinnedContext = input.ctx.pinnedSessionId ? deps.sessionPort.getContext(input.ctx.pinnedSessionId) : null
            const targetProjectId = usableProject(pinnedContext?.projectId)
              ?? usableProject(deps.stateStore.getFocus()?.projectId)
            if (!targetProjectId) {
              if (pinnedContext?.projectId !== undefined || deps.stateStore.getFocus()?.projectId !== undefined) {
                break // the current project is excluded — let the judge decide
              }
              logDecision('rules', 'unavailable')
              return { kind: 'unavailable' }
            }
            // Same empty-first-message discipline as 新开一个 (P1-10 B6).
            const decision = await deliverNew(targetProjectId, '')
            logDecision('rules', 'session', { projectId: targetProjectId, sessionId: landedIdOf(decision) })
            // POO-664 r2: same empty-first-message shape as 新开一个.
            return decision
          }
          case 'continue-last': {
            // 继续刚才那个: the focus session (lastRoute fallback).
            // P1-10 B5: a focus inside an excluded project is NOT continuable
            // — fall to the judge instead of re-admitting the project.
            const focus = deps.stateStore.getFocus() ?? (() => {
              const last = deps.stateStore.getLastRoute(input.channelKey)
              return last ? { sessionId: last.sessionId, projectId: last.projectId, at: last.at } : null
            })()
            if (!focus || !usableProject(focus.projectId ?? undefined)) {
              break // fall to the judge — nothing (usable) to continue yet
            }
            const decision = await deliverContinue(focus.sessionId, focus.projectId, text)
            logDecision('rules', 'session', { projectId: focus.projectId ?? undefined, sessionId: focus.sessionId })
            // POO-664 r2: the text WAS dispatched.
            return decision
          }
          case 'continue-named': {
            // 继续「X」: exact title fragment match over the visible sessions.
            const fragment = (gesture.titleFragment ?? '').trim().toLowerCase()
            const hit = fragment
              ? deps.sessionPort.listSpaceSessions().find(session =>
                  visible.has(session.projectId ?? '')
                  && session.title.toLowerCase().includes(fragment))
              : undefined
            if (!hit || !hit.projectId) break // fall to the judge
            const decision = await deliverContinue(hit.sessionId, hit.projectId, text)
            logDecision('rules', 'session', { projectId: hit.projectId, sessionId: hit.sessionId })
            // POO-664 r2: dispatched.
            return decision
          }
          case 'switch-project': {
            if (!gesture.projectId) break
            // R2 B6 (纠正手势根因): the「原会话」is the channel's LAST LANDING
            // (lastRoute — settleLanded writes it only when a message actually
            // landed), falling back to the pinned/quoted ctx. The GLOBAL focus
            // is NOT a correction target. R3 P2: ONLY the explicit phrase
            // corrects — a bare project name is an ORDINARY message.
            if (!isSwitchProjectPhrase(input.text)) break
            const lastRoute = deps.stateStore.getLastRoute(input.channelKey)
            const currentSessionId = input.ctx.pinnedSessionId
              ?? input.ctx.quotedSessionId
              ?? lastRoute?.sessionId
              ?? null
            if (!currentSessionId) break
            const decision = await correctToProject({
              gesture: gesture as FrontDeskGestureMatch & { kind: 'switch-project'; projectId: string },
              currentSessionId,
              originalText: text,
              sourceTag: input.sourceTag,
              channelKey: input.channelKey,
              ctx: input.ctx,
            })
            logDecision('rules', decision.kind, { projectId: gesture.projectId })
            return decision
          }
        }
      }

      // 4. 引用/钉住 ctx（无手势）— R2 P2: the QUOTE wins; the pin only
      //    governs messages without a quote target.
      if (input.ctx.quotedSessionId) {
        const decision = await deliverContinue(input.ctx.quotedSessionId, deps.sessionPort.getContext(input.ctx.quotedSessionId)?.projectId ?? null, text)
        logDecision('ctx', 'session', { sessionId: input.ctx.quotedSessionId })
        // POO-664 r2: dispatched.
        return decision
      }
      if (input.ctx.pinnedSessionId) {
        // POO-664 r2: onLanded (inside deliverContinue) precedes the dispatch.
        const decision = await deliverContinue(input.ctx.pinnedSessionId, deps.sessionPort.getContext(input.ctx.pinnedSessionId)?.projectId ?? null, text)
        logDecision('ctx', 'session', { sessionId: input.ctx.pinnedSessionId })
        // POO-664 r2: dispatched.
        return decision
      }

      // 5. judge: 快判 → 升级 → 兜底链（POO-665: 不再问）.
      const focus = deps.stateStore.getFocus()
      const promptInput = {
        text,
        ...(input.attachments !== undefined
          ? {
              attachments: input.attachments.map(attachment => ({
                type: attachment.type,
                ...(attachment.fileName !== undefined ? { fileName: attachment.fileName } : {}),
                ...(attachment.error !== undefined ? { error: attachment.error } : {}),
              })),
            }
          : {}),
        ...(input.quoteLine !== undefined ? { quoteLine: input.quoteLine } : {}),
        candidates: candidates.cards.map(card => ({
          card,
          continueSession: candidates.continueOf.get(card.projectId) ?? null,
        })),
        focus: focus ? { sessionId: focus.sessionId, projectId: focus.projectId, title: deps.sessionPort.getContext(focus.sessionId)?.title } : null,
      }
      const sessionProjects = new Map<string, string>()
      for (const card of candidates.cards) {
        const session = candidates.continueOf.get(card.projectId) ?? null
        if (session) sessionProjects.set(session.sessionId, card.projectId)
      }
      const verdict = await runJudge({
        complete: deps.complete,
        promptInput,
        candidates: { projectIds: visible, sessionProjects },
        hasConnection: deps.hasConnection?.() ?? true,
      })

      if (verdict.outcome === 'routed') {
        const result = verdict.result
        if (result.mode === 'continue' && result.sessionId) {
          const owner = sessionProjects.get(result.sessionId) ?? null
          const decision = await deliverContinue(result.sessionId, owner, text)
          logDecision('judge', 'session', { confidence: result.confidence, projectId: owner ?? undefined, sessionId: result.sessionId, judgeCalls: verdict.callDetails })
          // POO-664 r2: dispatched.
          return decision
        }
        const targetProjectId = result.projectId ?? fallbackProjectId(candidates.cards, candidates.continueOf)
        if (!targetProjectId) {
          logDecision('judge', 'unavailable', { confidence: result.confidence, judgeCalls: verdict.callDetails })
          return { kind: 'unavailable' }
        }
        const decision = await deliverNew(targetProjectId, text)
        logDecision('judge', 'session', { confidence: result.confidence, projectId: targetProjectId, sessionId: landedIdOf(decision), judgeCalls: verdict.callDetails })
        // POO-664 r2: dispatched ⇔ the landing text was non-empty.
        return decision
      }

      if (verdict.outcome === 'failed' && verdict.reason === 'no_connection') {
        // 无连接也如实回不了任何「已开工」的话——交给网关的 unavailable 语义.
        logDecision('judge', 'unavailable', { judgeCalls: verdict.callDetails })
        return { kind: 'unavailable' }
      }

      // POO-665 — 兜底链（升级仍不足 / 快判失败 timeout|error）：
      // 「消息里点名 > 最近在聊 > 默认项目」直接开工, 不再问.
      return await runFallbackChain(text, verdict.callDetails)


    // -------------------------------------------------------------------------
    // POO-665 — the correction flow + the fallback chain (closures over nothing
    // routeMessage-specific except their arguments).
    // -------------------------------------------------------------------------

    /** The correction flow: 原会话静默取消 + B 项目新会话 + 前情首条 + 原会话通知. */
    async function correctToProject(correction: {
      gesture: FrontDeskGestureMatch & { kind: 'switch-project'; projectId: string }
      currentSessionId: string | null
      originalText: string
      sourceTag: string
      channelKey: string
      ctx: FrontDeskRouteContext
    }): Promise<FrontDeskDecision> {
      const targetProject = correction.gesture.projectId
      const projectCards = await deps.projectsPort.listProjects()
      const projectName = projectCards?.find(card => card.projectId === targetProject)?.name ?? targetProject

      // B 项目新会话; 首条 = 转自 A › 原标题 + 原会话最近对话截断 + 用户原消息.
      // POO-516 修复轮（P2 纠正顺序）: LAND FIRST, cancel second.
      const original = correction.currentSessionId ? deps.sessionPort.getContext(correction.currentSessionId) : null
      const digest = correction.currentSessionId ? deps.sessionPort.recentDigest(correction.currentSessionId) : null
      const originalProjectName = original?.projectId
        ? projectCards?.find(card => card.projectId === original.projectId)?.name ?? original.projectId
        : null
      const frontMatter = original
        ? [`转自 ${sourceLineText(originalProjectName ?? projectName, original.title)}`, digest ? `前情：${digest}` : null].filter(Boolean).join('\n\n')
        : null
      const landing = landingOf(correction.originalText)
      const created = await deps.sessionPort.createSession({ projectId: targetProject })
      correction.ctx.onLanded?.(created.sessionId)
      const hasMedia = hasAttachments
      if (!hasMedia) {
        const firstMessage = [frontMatter, correction.originalText].filter(Boolean).join('\n\n')
        if (firstMessage.trim()) await deps.sessionPort.sendMessage(created.sessionId, firstMessage)
      }
      // POO-665 (P2): 决策前 settle — 网关稍后才送达 text+media.
      await settleLanded(created.sessionId, targetProject, correction.sourceTag, correction.channelKey)

      // 原会话在处理 → 静默取消（新会话已落成之后）.
      if (correction.currentSessionId) {
        try {
          await deps.sessionPort.cancelIfProcessing(correction.currentSessionId)
        } catch {
          // The correction proceeds even if the cancel raced a settle.
        }
      }

      // 原会话留通知 (R3 顺手: the SETTLED title).
      if (correction.currentSessionId) {
        try {
          const settledTitle = deps.sessionPort.getContext(created.sessionId)?.title ?? created.title
          await deps.sessionPort.appendSessionNotice(correction.currentSessionId, movedNotice(projectName, settledTitle))
        } catch {
          // The notice is best-effort — the move itself already happened.
        }
      }
      if (hasMedia) {
        // POO-665: 前情 rides the delivered text — the gateway's pipeline sends
        // it as the turn's user message together with the batch media.
        return {
          kind: 'session',
          sessionId: created.sessionId,
          text: [frontMatter, landing].filter(Boolean).join('\n\n'),
          reply: correctedAck(projectName),
        }
      }
      // POO-664 r2: dispatched rides (the corrected first message is always
      // non-empty in practice; read the honest value anyway).
      const dispatched = correction.originalText.trim().length > 0
      return { kind: 'replied', reply: { text: correctedAck(projectName) }, landedSessionId: created.sessionId, dispatched }
    }

    /**
     * POO-665 — 兜底链（替代问句）:
     *   1. 点名: visible project cards' names (≥2 chars, longest wins) inside
     *      the message text → continue/new in THAT project;
     *   2. 最近在聊: the first `listSpaceSessions()` session whose project is
     *      VISIBLE and usable → continue;
     *   3. 默认项目: the default marker (or 最近在用) → continue/new;
     *   4. 都无 → unavailable. NEVER setPendingAsk.
     */
    async function runFallbackChain(
      text: string,
      judgeCalls: Array<{ tier: string; ms: number; ok: boolean; reason?: string }>,
    ): Promise<FrontDeskDecision> {
      const normalizedText = text.trim().toLowerCase()
      // 1. 点名 (多名命中取最长).
      const named = candidates.cards
        .filter((card) => nameAppearsInText(normalizeName(card.name), normalizedText))
        .sort((a, b) => normalizeName(b.name).length - normalizeName(a.name).length)[0]
      if (named) {
        const continueSession = candidates.continueOf.get(named.projectId) ?? null
        const decision = continueSession
          ? await deliverContinue(continueSession.sessionId, named.projectId, text)
          : await deliverNew(named.projectId, text)
        logDecision('fallback', 'named', {
          projectId: named.projectId,
          sessionId: landedIdOf(decision),
          judgeCalls,
        })
        return decision
      }
      // 2. 最近在聊: listSpaceSessions order + visible AND usable (审查 P2:
      //    usableProject alone would re-admit a project hidden mid-flight).
      const recent = deps.sessionPort.listSpaceSessions().find(session =>
        session.projectId !== null
        && visible.has(session.projectId)
        && usableProject(session.projectId) !== undefined)
      if (recent) {
        const decision = await deliverContinue(recent.sessionId, recent.projectId, text)
        logDecision('fallback', 'recent', { projectId: recent.projectId ?? undefined, sessionId: recent.sessionId, judgeCalls })
        return decision
      }
      // 3. 默认项目 (fallbackProjectId: 默认标记 → 最近在用).
      const fallback = fallbackProjectId(candidates.cards, candidates.continueOf)
      if (fallback) {
        const continueSession = candidates.continueOf.get(fallback) ?? null
        const decision = continueSession
          ? await deliverContinue(continueSession.sessionId, fallback, text)
          : await deliverNew(fallback, text)
        logDecision('fallback', 'default', {
          projectId: fallback,
          sessionId: landedIdOf(decision),
          judgeCalls,
        })
        return decision
      }
      logDecision('fallback', 'unavailable', { judgeCalls })
      return { kind: 'unavailable' }
    }
    },

    async sourceLine(sessionId: string): Promise<{ text: string } | null> {
      const context = deps.sessionPort.getContext(sessionId)
      if (!context?.projectId) return null
      const projects = await deps.projectsPort.listProjects()
      const project = projects?.find(card => card.projectId === context.projectId)
      if (!project) return null
      return { text: sourceLineText(project.name, context.title) }
    },
  }
}
