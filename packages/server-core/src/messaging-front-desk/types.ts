/**
 * POO-514 V6 — messaging front desk: server-side types and ports.
 *
 * The front desk is the ROUTING BRAIN behind the gateway's
 * `routeWithFrontDesk` seam (gateway V1 types): it decides where an inbound
 * platform message lands. It never touches adapters — the returned decision
 * carries everything the GATEWAY needs, including the text it must deliver
 * (易错六处 #3: 问句由前台层直发 → 返回结构让网关发).
 *
 * Every collaborator is an INJECTED PORT (tests run with fakes; the
 * SessionManager composition is the production wiring):
 *  - SessionPort      — session create/continue/notice/stamp operations
 *  - ProjectsPort     — the r3 project cards of the current scope
 *  - CompletePort     — the runHeadlessCompletion-backed model call
 *  - StateStore       — front-desk-state.json (focus / pendingAsk / lastRoute)
 *  - DecisionLog      — the front_desk_decision log
 *  - ScopePort        — the runtime fence (非活动空间一律 unavailable)
 */

import type { FrontDeskRouteContext, IncomingAttachment } from '@polo-ai/messaging-gateway'

/** One routable project of the current scope (r3 list, member-visible). */
export interface FrontDeskProjectCard {
  projectId: string
  name: string
  purpose?: string
  instructions?: string
}

/** A listable session summary (space/project listing already applied). */
export interface FrontDeskSessionSummary {
  sessionId: string
  projectId: string | null
  title: string
  lastMessageAt: number
  topicSummary?: string
  topicSummaryAt?: number
}

/** The context of ONE session (for the correction flow / source line). */
export interface FrontDeskSessionContext {
  sessionId: string
  projectId: string | null
  title: string
  sourceLabelSuppressed?: string[]
  topicSummary?: string
  topicSummaryAt?: number
}

/** Everything the front desk needs from the SessionManager. */
export interface FrontDeskSessionPort {
  /** Listable sessions of the current space, most recent first. */
  listSpaceSessions(): FrontDeskSessionSummary[]
  /** One session's context; null when unknown. */
  getContext(sessionId: string): FrontDeskSessionContext | null
  /**
   * Create a session inside a project (换项目不走分支 — always a NEW
   * session) and return its id. The first message rides sendMessage.
   */
  createSession(input: { projectId: string; name?: string }): Promise<{ sessionId: string; title: string }>
  /** Continue a session (invocationSource 'messaging' is the port's duty). */
  sendMessage(sessionId: string, message: string): Promise<void>
  /** 静默取消 an in-flight turn; true when one was actually cancelled. */
  cancelIfProcessing(sessionId: string): Promise<boolean>
  /** Append a non-turn info message (「已转到 B 项目 › 标题」). */
  appendSessionNotice(sessionId: string, message: string): Promise<void>
  /** Stamp the protected source label (未抑制才打，V4). */
  ensureSourceLabel(sessionId: string, sourceTag: string): Promise<void>
  /** The space's default-project marker (POO-240), null when unset. */
  defaultProjectId(): string | null
  /** The truncated recent-conversation digest (correction 前情). */
  recentDigest(sessionId: string): string | null
}

/** The r3 project list of the current scope; null = unavailable. */
export interface FrontDeskProjectsPort {
  listProjects(): Promise<FrontDeskProjectCard[] | null>
}

/** The model call (runHeadlessCompletion-backed); tier decides mini/off vs
 * default/default — the timeout and threshold policy live in judge.ts. */
export interface FrontDeskCompletePort {
  complete(input: { prompt: string; tier: 'quick' | 'escalated' }): Promise<string>
}

// ---------------------------------------------------------------------------
// State store (front-desk-state.json, same dir as bindings.json)
// ---------------------------------------------------------------------------

export interface FrontDeskAskOption {
  kind: 'new' | 'continue'
  projectId: string
  /** continue only. */
  sessionId?: string
  /** continue only — display title. */
  title?: string
}

export interface FrontDeskPendingAsk {
  options: FrontDeskAskOption[]
  /** The ORIGINAL user message the ask is deferred for (delivered on pick). */
  originalText: string
  expiresAt: number
}

export interface FrontDeskFocus {
  sessionId: string
  projectId: string | null
  at: number
}

export interface FrontDeskLastRoute {
  sessionId: string
  projectId: string | null
  at: number
}

/** 10 minutes — the ask's expiry (过期的问句不再可回答). */
export const FRONT_DESK_PENDING_ASK_TTL_MS = 10 * 60 * 1000

export interface FrontDeskStateStore {
  getFocus(): FrontDeskFocus | null
  setFocus(focus: FrontDeskFocus): void
  getPendingAsk(channelKey: string): FrontDeskPendingAsk | null
  setPendingAsk(channelKey: string, ask: FrontDeskPendingAsk): void
  clearPendingAsk(channelKey: string): void
  getLastRoute(channelKey: string): FrontDeskLastRoute | null
  setLastRoute(channelKey: string, route: FrontDeskLastRoute): void
}

/** The front_desk_decision log ({tier,decision,confidence,projectId,sessionId,ms}). */
export interface FrontDeskDecisionLog {
  decision(entry: {
    tier: string
    decision: string
    confidence?: number
    projectId?: string
    sessionId?: string
    ms: number
  }): void
}

// ---------------------------------------------------------------------------
// Decisions & judge
// ---------------------------------------------------------------------------

/**
 * The SERVER-side decision. 'passthrough' is front-desk-only (slash commands
 * and anything the legacy chain must own) — the host adapter maps it to
 * "skip the front desk" WITHOUT touching the locked V1 gateway seam type.
 * `replied`/`unavailable` may carry a reply the GATEWAY delivers
 * (the front desk never touches adapters itself).
 */
export type FrontDeskDecision =
  | {
      kind: 'session'
      sessionId: string
      pin?: boolean
      /**
       * POO-665: the landing text the GATEWAY delivers through its
       * attachment pipeline (ingest → archive → tmp cleanup) — a decision
       * with `text` NEVER rides the front desk's sessionPort path (the port
       * carries no attachments; media would drop). Always present on the
       * front desk's 'session' verdicts.
       */
      text: string
      /**
       * POO-665: a user-visible line the CONTROLLER sends first (the
       * correction's 「好，转到…」 ack) before the gateway delivers `text`.
       */
      reply?: string
    }
  | {
      kind: 'replied'
      reply?: { text: string; response?: unknown }
      /**
       * POO-516 修复轮（P1-1）: present on every SESSION LANDING — the
       * sessionId the message was delivered into. The host adapter maps it
       * onto the gateway decision so the gateway keeps the reply-delivery
       * binding (and releases a stale pin, ROUTE-14). Without it the
       * session's eventual assistant reply has no delivery route (the
       * reviewer's P1-1 delivery gap).
       */
      landedSessionId?: string
      /**
       * POO-664 r2 (P1-1 dispatched): true ⇔ this decision REALLY dispatched
       * the user's text into `landedSessionId` via sessionPort.sendMessage;
       * false ⇔ landing/focus-move/pure-reply only (no session event can
       * follow — the gateway settles the chat feedback immediately). The
       * INVARIANT every replied decision satisfies:
       * `dispatched === true || reply !== undefined`.
       */
      dispatched?: boolean
    }
  | { kind: 'unavailable'; reply?: { text: string } }
  | { kind: 'passthrough' }

/** What the routeMessage caller hands in (gateway V1 FrontDeskRouteContext). */
export interface FrontDeskRouteInput {
  sourceTag: string
  channelKey: string
  text: string
  /**
   * POO-665: kept TYPED for wire compat but no longer read — the quote's
   * original content arrives rendered as `quoteLine` (+ quote attachments
   * in `attachments`), enriched by the gateway's inbound stage.
   */
  quotedText?: string
  /**
   * POO-665: the merge batch's attachments. Non-empty ⇒ every landing
   * returns the 'session' decision (the gateway pipeline carries the media);
   * the port path would silently drop them.
   */
  attachments?: IncomingAttachment[]
  /** POO-665: the rendered quote-forward line — FIRST line of every landing. */
  quoteLine?: string
  /** POO-665: model-face media notes — LAST lines of every landing. */
  attachmentNotes?: string[]
  ctx: FrontDeskRouteContext
}

/** The strict-JSON judge output (validated server-side before use). */
export interface JudgeResult {
  /** 'new-one' | 'new-topic' | 'continue-last' | 'continue' | 'switch-project' | 'list-recent' | 'none' */
  gesture: string
  projectId?: string
  mode?: 'new' | 'continue'
  sessionId?: string
  sameThread?: boolean
  confidence: number
}

/** The candidate sets the judge's output is validated against. */
export interface JudgeCandidates {
  projectIds: ReadonlySet<string>
  /** sessionId → projectId for every session offered in the prompt. */
  sessionProjects: ReadonlyMap<string, string>
}

/** The scope tuple (runtime fence). null = 非活动空间. */
export interface FrontDeskScope {
  accountId: string
  productSpaceId: string
}

/** The scope port — the fence, re-derived per call. */
export interface FrontDeskScopePort {
  getScope(): FrontDeskScope | null
}

/** The front desk's brain, fully wired. */
export interface FrontDeskCoordinator {
  routeMessage(input: FrontDeskRouteInput): Promise<FrontDeskDecision>
  /** The 来源行 ({项目名} › {会话标题}) for the gateway seam's source line. */
  sourceLine(sessionId: string): Promise<{ text: string } | null>
}
