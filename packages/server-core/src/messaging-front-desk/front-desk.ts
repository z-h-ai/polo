/**
 * POO-514 V6 — the front desk's main orchestration.
 *
 * 规则层先行不调模型（斜杠放行 / 挂起问句数字回答 / 高置信手势 / 项目名精确
 * 匹配）→ judge（快判→升级→问句）→ 决定 → 落会话（createSession / 续会话 +
 * sendMessage invocationSource 'messaging'）→ 更新 focus / lastRoute →
 * ensureSourceLabel 打标（未抑制）→ 返回 decision.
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
  askOptionNew,
  buildAskBody,
  buildListBody,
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

  /** 新开会话 + 首条消息 (invocationSource 'messaging' rides the port).
   * POO-516 修复轮（P1-10 B6）: an EMPTY first message creates the session
   * WITHOUT a fake user prompt — the gesture literals (新开一个/换个话题)
   * must never become the session's first message.
   * POO-664 r2 (P1-1): the return carries `dispatched` — true ⇔ the user's
   * text REALLY went through sendMessage (a session event WILL arrive and
   * settle the chat feedback); false ⇔ landing/focus move only (永远等不到
   * 会话事件 — the gateway must settle the token NOW, not strand the 表
   * 情 into a phantom 还在办). */
  async function landNewSession(projectId: string, firstMessage: string, sourceTag: string, channelKey: string, ctx: FrontDeskRouteContext): Promise<{ sessionId: string; title: string; dispatched: boolean }> {
    const created = await deps.sessionPort.createSession({ projectId })
    // POO-578 真机缺口③: the reply route must exist BEFORE the first
    // message rides sendMessage — a fast turn's reply event otherwise
    // outruns the decision-time registration and silently vanishes.
    ctx.onLanded?.(created.sessionId)
    const dispatched = firstMessage.trim().length > 0
    if (dispatched) {
      await deps.sessionPort.sendMessage(created.sessionId, firstMessage)
    }
    await settleLanded(created.sessionId, projectId, sourceTag, channelKey)
    return { sessionId: created.sessionId, title: created.title, dispatched }
  }

  /** Build the ask's numbered options from the candidates (focus continue
   * first, then new — capped at NUMBERED_MAX). */
  function buildAskOptions(
    cards: readonly FrontDeskProjectCard[],
    continueOf: Map<string, FrontDeskSessionSummary | null>,
  ): { options: FrontDeskAskOption[]; labels: string[] } {
    const options: FrontDeskAskOption[] = []
    const labels: string[] = []
    for (const card of cards) {
      const continueSession = continueOf.get(card.projectId) ?? null
      if (continueSession) {
        options.push({ kind: 'continue', projectId: card.projectId, sessionId: continueSession.sessionId, title: continueSession.title })
        labels.push(askOptionContinue(card.name, continueSession.title))
      }
      options.push({ kind: 'new', projectId: card.projectId })
      labels.push(askOptionNew(card.name))
      if (options.length >= NUMBERED_MAX) break
    }
    return { options: options.slice(0, NUMBERED_MAX), labels: labels.slice(0, NUMBERED_MAX) }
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

  /** The correction flow: 原会话静默取消 + B 项目新会话 + 前情首条 + 原会话通知. */
  async function correctToProject(input: {
    gesture: FrontDeskGestureMatch & { kind: 'switch-project'; projectId: string }
    currentSessionId: string | null
    originalText: string
    sourceTag: string
    channelKey: string
    ctx: FrontDeskRouteContext
  }): Promise<FrontDeskDecision> {
    const targetProject = input.gesture.projectId
    const projectCards = await deps.projectsPort.listProjects()
    const projectName = projectCards?.find(card => card.projectId === targetProject)?.name ?? targetProject

    // B 项目新会话; 首条 = 转自 A › 原标题 + 原会话最近对话截断 + 用户原消息.
    // POO-516 修复轮（P2 纠正顺序）: LAND FIRST, cancel second — the old
    // order killed the in-flight turn before the new session existed, so a
    // failed createSession left the user with a cancelled turn and nothing.
    const original = input.currentSessionId ? deps.sessionPort.getContext(input.currentSessionId) : null
    const digest = input.currentSessionId ? deps.sessionPort.recentDigest(input.currentSessionId) : null
    const originalProjectName = original?.projectId
      ? projectCards?.find(card => card.projectId === original.projectId)?.name ?? original.projectId
      : null
    const frontMatter = original
      ? [`转自 ${sourceLineText(originalProjectName ?? projectName, original.title)}`, digest ? `前情：${digest}` : null].filter(Boolean).join('\n\n')
      : null
    const firstMessage = [frontMatter, input.originalText].filter(Boolean).join('\n\n')
    const created = await landNewSession(targetProject, firstMessage, input.sourceTag, input.channelKey, input.ctx)

    // 原会话在处理 → 静默取消（新会话已落成之后）.
    if (input.currentSessionId) {
      try {
        await deps.sessionPort.cancelIfProcessing(input.currentSessionId)
      } catch {
        // The correction proceeds even if the cancel raced a settle.
      }
    }

    // 原会话留通知. R3 顺手: the notice names the session by its SETTLED
    // title (the createSession return may still carry a placeholder id —
    // read the context back once the name is ready; fall back to the
    // creation title, then the id).
    if (input.currentSessionId) {
      try {
        const settledTitle = deps.sessionPort.getContext(created.sessionId)?.title ?? created.title
        await deps.sessionPort.appendSessionNotice(input.currentSessionId, movedNotice(projectName, settledTitle))
      } catch {
        // The notice is best-effort — the move itself already happened.
      }
    }
    // 修复轮（P1-1）: the corrected landing ALSO names its session — the
    // reply-delivery binding follows the new session (and a stale pin on the
    // corrected-away session is released by the gateway, ROUTE-14).
    // POO-664 r2: dispatched rides (:204 — the corrected first message is
    // always non-empty, so true in practice; read the computed field anyway).
    return { kind: 'replied', reply: { text: correctedAck(projectName) }, landedSessionId: created.sessionId, dispatched: created.dispatched }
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

      // 2. 挂起问句的回答 (10 分钟内有效): 数字，或问句尾行承诺的项目名.
      const pendingAsk = deps.stateStore.getPendingAsk(input.channelKey)
      if (pendingAsk) {
        const picked = matchNumberReply(input.text, pendingAsk.options)
          ?? matchProjectNameReply(input.text, pendingAsk.options, candidates.cards)
        if (picked) {
          deps.stateStore.clearPendingAsk(input.channelKey)
          if (picked.kind === 'continue' && picked.sessionId) {
            // POO-516 修复轮（P1-10 B3）: a LIST pick carries NO deferred
            // text — the pick moves the focus only. Sending the empty
            // originalText was an empty user message plus silence; now it
            // lands with a short ack instead.
            const deferred = pendingAsk.originalText.trim()
            if (deferred) {
              input.ctx.onLanded?.(picked.sessionId)
              await deps.sessionPort.sendMessage(picked.sessionId, pendingAsk.originalText)
              await settleLanded(picked.sessionId, picked.projectId, input.sourceTag, input.channelKey)
              logDecision('rules', 'session', { projectId: picked.projectId, sessionId: picked.sessionId })
              // POO-664 r2 (:270 数字续): the deferred text WAS dispatched.
              return { kind: 'replied', landedSessionId: picked.sessionId, dispatched: true }
            }
            await settleLanded(picked.sessionId, picked.projectId, input.sourceTag, input.channelKey)
            logDecision('rules', 'session', { projectId: picked.projectId, sessionId: picked.sessionId })
            // POO-664 r2 (:275-278 列表选编号): a pure pick-ack — focus move
            // only, no dispatch, no session event can follow.
            return {
              kind: 'replied',
              reply: { text: continuePickAck(picked.title ?? '') },
              landedSessionId: picked.sessionId,
              dispatched: false,
            }
          }
          const created = await landNewSession(picked.projectId, pendingAsk.originalText, input.sourceTag, input.channelKey, input.ctx)
          logDecision('rules', 'session', { projectId: picked.projectId, sessionId: created.sessionId })
          // POO-664 r2 (:282 数字新开): dispatched ⇔ the ask carried text.
          return { kind: 'replied', landedSessionId: created.sessionId, dispatched: created.dispatched }
        }
        // POO-516 修复轮（P1-10 B2）: the reply was NOT an answer — the ask
        // is stale from here on. It used to survive any sentence in between,
        // so a much later bare number hijacked the fresh message and re-sent
        // the long-forgotten deferred text.
        deps.stateStore.clearPendingAsk(input.channelKey)
        logDecision('rules', 'ask-invalidated')
      }

      // 3. 高置信手势 / 项目名精确匹配 (rules layer — no model).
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
              // POO-664 r2 (:303 空列表): a pure reply — nothing dispatched.
              return { kind: 'replied', reply: { text: LIST_EMPTY }, dispatched: false }
            }
            // The list doubles as a numbered ask (continue-only): picking a
            // number moves the conversation's focus to that session — the
            // NEXT substantive message routes there via the focus-aware judge.
            const options: FrontDeskAskOption[] = recent.map(session => ({
              kind: 'continue' as const,
              projectId: session.projectId!,
              sessionId: session.sessionId,
              title: session.title,
            }))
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
            // POO-664 r2 (:325 最近列表): a pure reply — nothing dispatched.
            return { kind: 'replied', reply: { text: buildListBody(labels) }, dispatched: false }
          }
          case 'new-one': {
            // 新开一个: the pinned/focus/default project, in that order.
            // P1-10 B5: excluded projects don't qualify. P1-10 B6: the
            // gesture literal is NOT the first prompt — the session starts
            // empty.
            const pinnedContext = input.ctx.pinnedSessionId ? deps.sessionPort.getContext(input.ctx.pinnedSessionId) : null
            const targetProjectId = usableProject(pinnedContext?.projectId)
              ?? usableProject(deps.stateStore.getFocus()?.projectId)
              ?? fallbackProjectId(candidates.cards, candidates.continueOf)
            if (!targetProjectId) {
              logDecision('rules', 'unavailable')
              return { kind: 'unavailable' }
            }
            const created = await landNewSession(targetProjectId, '', input.sourceTag, input.channelKey, input.ctx)
            logDecision('rules', 'session', { projectId: targetProjectId, sessionId: created.sessionId })
            // POO-664 r2 (:342 新开一个 — the P1 ROOT CAUSE): empty first
            // message → dispatched=false. MUST stay honest (写死 true would
            // strand the feedback marks forever).
            return { kind: 'replied', landedSessionId: created.sessionId, dispatched: created.dispatched }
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
            const created = await landNewSession(targetProjectId, '', input.sourceTag, input.channelKey, input.ctx)
            logDecision('rules', 'session', { projectId: targetProjectId, sessionId: created.sessionId })
            // POO-664 r2 (:360 换个话题): same empty-first-message shape as
            // 新开一个 → dispatched=false.
            return { kind: 'replied', landedSessionId: created.sessionId, dispatched: created.dispatched }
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
            input.ctx.onLanded?.(focus.sessionId)
            await deps.sessionPort.sendMessage(focus.sessionId, input.text)
            await settleLanded(focus.sessionId, focus.projectId, input.sourceTag, input.channelKey)
            logDecision('rules', 'session', { projectId: focus.projectId ?? undefined, sessionId: focus.sessionId })
            // POO-664 r2 (:377 继续刚才): the text WAS dispatched.
            return { kind: 'replied', landedSessionId: focus.sessionId, dispatched: true }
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
            input.ctx.onLanded?.(hit.sessionId)
            await deps.sessionPort.sendMessage(hit.sessionId, input.text)
            await settleLanded(hit.sessionId, hit.projectId, input.sourceTag, input.channelKey)
            logDecision('rules', 'session', { projectId: hit.projectId, sessionId: hit.sessionId })
            // POO-664 r2 (:392 继续「X」): dispatched.
            return { kind: 'replied', landedSessionId: hit.sessionId, dispatched: true }
          }
          case 'switch-project': {
            if (!gesture.projectId) break
            // R2 B6 (纠正手势根因): the「原会话」is the channel's LAST LANDING
            // (lastRoute — settleLanded writes it only when a message actually
            // landed), falling back to the pinned/quoted ctx. The GLOBAL focus
            // is NOT a correction target: it belongs to whatever other task is
            // running, and「correcting」it cancelled unrelated turns and left
            // false 已转到 notices.
            // No ctx and no lastRoute → this bare project name / phrase is an
            // ORDINARY message — the judge decides (an ask may answer it).
            // R3 P2: ONLY the explicit phrase corrects. A BARE project name
            // typed while this channel's previous task is still running means
            // 「现在看这个项目」 — an ordinary message; the judge routes it
            // without killing the running task (no cancel, no 已转到).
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
              originalText: input.text,
              sourceTag: input.sourceTag,
              channelKey: input.channelKey,
              ctx: input.ctx,
            })
            logDecision('rules', decision.kind, { projectId: gesture.projectId })
            return decision
          }
        }
      }

      // 4. 引用/钉住 ctx（无手势）— R2 P2: the QUOTE wins (引用是手势的一种 —
      //    the user deliberately pointed at another session's reply); the pin
      //    only governs messages without a quote target. quoted → 被引会话
      //    （引用命中不再改绑 — no pin rides the decision）; pinned → 钉住会话.
      if (input.ctx.quotedSessionId) {
        input.ctx.onLanded?.(input.ctx.quotedSessionId)
        await deps.sessionPort.sendMessage(input.ctx.quotedSessionId, input.text)
        const context = deps.sessionPort.getContext(input.ctx.quotedSessionId)
        await settleLanded(input.ctx.quotedSessionId, context?.projectId ?? null, input.sourceTag, input.channelKey)
        logDecision('ctx', 'session', { sessionId: input.ctx.quotedSessionId })
        // POO-664 r2 (:439 引用续聊): dispatched.
        return { kind: 'replied', landedSessionId: input.ctx.quotedSessionId, dispatched: true }
      }
      if (input.ctx.pinnedSessionId) {
        // POO-664 r2 (:446 钉住): the onLanded registration aligns with the
        // quote path (:434) — the reply route exists BEFORE the dispatch,
        // and the gateway's closure token binds at the same moment (裁决
        // 采纳). Idempotent with the gateway's landedSessionId re-bind.
        input.ctx.onLanded?.(input.ctx.pinnedSessionId)
        await deps.sessionPort.sendMessage(input.ctx.pinnedSessionId, input.text)
        const context = deps.sessionPort.getContext(input.ctx.pinnedSessionId)
        await settleLanded(input.ctx.pinnedSessionId, context?.projectId ?? null, input.sourceTag, input.channelKey)
        logDecision('ctx', 'session', { sessionId: input.ctx.pinnedSessionId })
        // POO-664 r2 (:446 钉住): dispatched.
        return { kind: 'replied', landedSessionId: input.ctx.pinnedSessionId, dispatched: true }
      }

      // 5. judge: 快判 → 升级 → 问句.
      const focus = deps.stateStore.getFocus()
      const promptInput = {
        text: input.text,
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
          input.ctx.onLanded?.(result.sessionId)
          await deps.sessionPort.sendMessage(result.sessionId, input.text)
          const owner = sessionProjects.get(result.sessionId) ?? null
          await settleLanded(result.sessionId, owner, input.sourceTag, input.channelKey)
          logDecision('judge', 'session', { confidence: result.confidence, projectId: owner ?? undefined, sessionId: result.sessionId, judgeCalls: verdict.callDetails })
          // POO-664 r2 (:479 判定续): dispatched.
          return { kind: 'replied', landedSessionId: result.sessionId, dispatched: true }
        }
        const targetProjectId = result.projectId ?? fallbackProjectId(candidates.cards, candidates.continueOf)
        if (!targetProjectId) {
          logDecision('judge', 'unavailable', { confidence: result.confidence, judgeCalls: verdict.callDetails })
          return { kind: 'unavailable' }
        }
        const created = await landNewSession(targetProjectId, input.text, input.sourceTag, input.channelKey, input.ctx)
        logDecision('judge', 'session', { confidence: result.confidence, projectId: targetProjectId, sessionId: created.sessionId, judgeCalls: verdict.callDetails })
        // POO-664 r2 (:488 判定新开): dispatched ⇔ the original text was
        // non-empty (a media-only 665 message lands empty — 写死 true 回到
        // 卡死; the honest false settles the feedback immediately).
        return { kind: 'replied', landedSessionId: created.sessionId, dispatched: created.dispatched }
      }

      if (verdict.outcome === 'failed' && verdict.reason === 'no_connection') {
        // 无连接也如实回不了任何「已开工」的话——交给网关的 unavailable 语义.
        logDecision('judge', 'unavailable', { judgeCalls: verdict.callDetails })
        return { kind: 'unavailable' }
      }

      // 仍不足 / 快判失败 → 选项问句（original text deferred in the ask）.
      if (candidates.cards.length === 0) {
        // 不沾: 默认项目标记 → 最近在用 → 都无 unavailable.
        const fallback = fallbackProjectId(candidates.cards, candidates.continueOf)
        if (!fallback) {
          logDecision('judge', 'unavailable')
          return { kind: 'unavailable' }
        }
        const created = await landNewSession(fallback, input.text, input.sourceTag, input.channelKey, input.ctx)
        logDecision('judge', 'session', { projectId: fallback, sessionId: created.sessionId })
        // POO-664 r2 (:507 兜底): dispatched ⇔ the original text was
        // non-empty (same honest rule as :488).
        return { kind: 'replied', landedSessionId: created.sessionId, dispatched: created.dispatched }
      }
      const ask = buildAskOptions(candidates.cards, candidates.continueOf)
      deps.stateStore.setPendingAsk(input.channelKey, {
        options: ask.options,
        originalText: input.text,
        expiresAt: Date.now(),
      })
      logDecision('judge', 'ask', {
        confidence: verdict.outcome === 'insufficient' ? verdict.result?.confidence : undefined,
        judgeCalls: verdict.callDetails,
      })
      // POO-664 r2 (:519 选项问句): a pure reply (the deferred text rides
      // the ask, dispatched only on a later pick).
      return { kind: 'replied', reply: { text: buildAskBody(ask.labels) }, dispatched: false }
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

