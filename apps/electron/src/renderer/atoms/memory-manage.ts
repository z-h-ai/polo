/**
 * POO-260 U-C11 — the memory manage page's renderer-side entry facts.
 *
 * 卡片显示门（D9/MEM-03）＝已登录 且 运营开（isPersonalMemoryConfigured 的
 * Main 侧事实，经 LOCAL_ONLY RPC 读到——renderer 不直接读 config.json）。
 * 用户每空间开关**不参与**卡片显示：冻结态（开关关）管理面仍可进（MEM-29）。
 * undefined＝还没取到（首帧不渲染门内入口，fail closed——运营未配置/未登录
 * 窗口永远拿不到 visible:true，卡片不渲染）。
 */
import { atom, useAtomValue, useSetAtom } from 'jotai'
import { useEffect } from 'react'

export type MemoryManageVisibility = boolean | undefined

export const memoryManageVisibilityAtom = atom<MemoryManageVisibility>(undefined)

// 批 3 终轮 P2-h：refreshCounterAtom＋refreshMemoryManageVisibilityAtom 删除
// ——零调用方（重取面由 hook 内的 LLM_Connection:changed 订阅＋accountId
// effect deps 承载，本文件 P2-l 已闭环）。
let refreshSeq = 0

/**
 * 卡片显示门的取数钩子（挂载即取；取不到保持 undefined＝不渲染）。
 * 批 3 复查 P2-l：两个运行时重取源——
 * ① SYNC_CONNECTIONS 完成广播（LLM_Connection:changed，运营开关在运行时翻转
 *   即随之生效——D7「提交即生效，下一次 SYNC_CONNECTIONS 后入口出现」）；
 * ② 账号/空间上下文变化（accountId 参数进 effect deps——登录态切换重取）。
 */
export function useMemoryManageVisibility(accountId?: string | null): MemoryManageVisibility {
  const visibility = useAtomValue(memoryManageVisibilityAtom)
  const setVisibility = useSetAtom(memoryManageVisibilityAtom)
  useEffect(() => {
    let cancelled = false
    const fetchVisibility = (): void => {
      const seq = ++refreshSeq
      // POO-678: `?.` — the bridge can be absent/partial (isolated renderer
      // suites stand up curated electronAPI doubles; an early mount before
      // the bridge is fully up would otherwise throw SYNCHRONOUSLY here and
      // crash the tree, breaking the fail-closed contract documented below:
      // 取不到＝保持 undefined → 门内入口不渲染). Same guard convention as
      // the onLlmConnectionsChanged listener line below.
      void window.electronAPI.memoryVisibility?.()
        ?.then(outcome => {
          if (!cancelled && seq === refreshSeq) setVisibility(outcome.visible === true)
        })
        ?.catch(() => {
          // 取不到（桥未就绪等）＝保持 undefined → 门内入口不渲染（fail closed）。
        })
    }
    fetchVisibility()
    // ① SYNC_CONNECTIONS 完成广播（监听器本身永不重取失败反噬页面）。
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = window.electronAPI.onLlmConnectionsChanged?.(() => fetchVisibility()) ?? undefined
    } catch {
      // 桥未就绪（隔离测试等）——挂载取数仍在。
    }
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [accountId, setVisibility])
  return visibility
}
