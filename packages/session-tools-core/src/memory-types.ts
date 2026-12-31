/**
 * POO-260 U-C6 — 个人记忆通道的 session-tools-core 面。
 *
 * 分层路由由调用模型声明意图、服务端校验（锁定 Plan D11）：`remember` 的
 * scope 是模型声明，服务端（admin 批 2）最终校验空间/项目归属；`share:true`
 * 不写记忆，转发既有 `project_context_suggest` 的「提议—用户确认」流程。
 *
 * Facade 由 session 层（SessionManager）按调用装配（同 getProjectContext
 * 纪律）：null＝通道未生效（未登录窗口/运营未配/用户开关关）——工具面回退
 * 旧行为，绝不伪造记忆操作结果。
 */

/** 单条 remember 声明（模型侧意图；服务端校验为第二道门）。 */
export interface MemoryRememberItem {
  /** 要记住的内容（一句话；≤2000 字符走服务端上限，超限工具结果提示拆分）。 */
  text: string
  /** 声明层级：缺省 about_me→全局层；project→项目层（须绑定项目）。 */
  scope?: 'about_me' | 'project'
  /** 裁决②：可选类目声明；缺省由 facade 推断（about_me→preference、project→background）。 */
  category?: 'preference' | 'ongoing' | 'lesson' | 'background'
  /**
   * true＝不写个人记忆，转发项目事实源的确认流程（用户勾选确认后才写）。
   * 无项目工具资格时回退项目层私有写入并在结果中说明。
   */
  share?: boolean
}

export interface MemoryRememberItemResult {
  text: string
  outcome: 'saved' | 'unchanged' | 'error' | 'shared_proposed' | 'shared_fallback_private'
  detail?: string
}

export interface MemoryRememberOutcome {
  ok: boolean
  items: MemoryRememberItemResult[]
  /** 建议进入项目确认流程的条数（share:true 且有资格）。 */
  sharedCount: number
  error?: string
}

export interface MemoryForgetOutcome {
  ok: boolean
  /** 命中的活动条数（全部入回收站＋写抑制）。 */
  matchedCount: number
  /** 无匹配也写了抑制的条数（防未来沉淀，D11）。 */
  suppressedWithoutMatch: number
  /** 顺带④：预校验剔除的条数（归一化 <4 或原文 >500），结果里说明。 */
  dropped?: number
  /** 剔除条目的原文（与 dropped 同序同长；结果说明里逐条可见）。 */
  droppedTexts?: string[]
  error?: string
}

export interface MemorySearchToolHit {
  id: string
  kind: 'entry' | 'digest'
  category?: string
  title?: string
  body: string
  /** admin 契约：时间为 ISO 字符串。 */
  updatedAt?: string
  occurredAt?: string
  sourceSessionId?: string
  turnId?: string
  sessionTitle?: string
}

export interface MemorySearchToolOutcome {
  ok: boolean
  hits: MemorySearchToolHit[]
  error?: string
}

/**
 * 记忆通道 facade（SessionManager 装配；每个方法自取新鉴权）。永不抛错：
 * 故障折进 outcome.error（MEM-16 文案由 handler 统一）。
 */
export interface PersonalMemoryChannelFacade {
  remember(items: MemoryRememberItem[]): Promise<MemoryRememberOutcome>
  forget(texts: string[]): Promise<MemoryForgetOutcome>
  search(args: {
    query?: string
    list?: boolean
    scope?: 'global' | 'project' | 'history'
    projectId?: string
    sinceDays?: number
    limit?: number
  }): Promise<MemorySearchToolOutcome>
}
