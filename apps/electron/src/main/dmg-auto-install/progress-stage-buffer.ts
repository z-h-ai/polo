/**
 * POO-484 — 进度窗阶段文案缓存（审查 P2-16 的可测纯逻辑）。
 *
 * 独立成无依赖模块：progress-window.ts 依赖 electron，isolated 单测不能
 * import；这里只有纯内存逻辑，窗口层永远「先写缓存再投递」，did-finish-load
 * 后取 current() 补发最新一条，页面加载冲不掉已发出的阶段。
 */

export interface StageTextBuffer {
  /** 记录最新阶段文案。 */
  set(text: string): void
  /** 当前最新文案（无则 null）——did-finish-load 后补发用。 */
  current(): string | null
}

export function createStageTextBuffer(): StageTextBuffer {
  let latest: string | null = null
  return {
    set: (text: string) => {
      latest = text
    },
    current: () => latest,
  }
}
