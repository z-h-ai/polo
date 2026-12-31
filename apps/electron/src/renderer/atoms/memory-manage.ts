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

const refreshCounterAtom = atom(0)

/** 请求一次可见性刷新（SYNC_CONNECTIONS/登录态变化等场景重取）。 */
export const refreshMemoryManageVisibilityAtom = atom(null, (get, set) => {
  set(refreshCounterAtom, get(refreshCounterAtom) + 1)
})

let refreshSeq = 0

/** 卡片显示门的取数钩子（挂载即取；取不到保持 undefined＝不渲染）。 */
export function useMemoryManageVisibility(): MemoryManageVisibility {
  const visibility = useAtomValue(memoryManageVisibilityAtom)
  const refreshCounter = useAtomValue(refreshCounterAtom)
  const setVisibility = useSetAtom(memoryManageVisibilityAtom)
  useEffect(() => {
    const seq = ++refreshSeq
    let cancelled = false
    void window.electronAPI.memoryVisibility()
      .then(outcome => {
        if (!cancelled && seq === refreshSeq) setVisibility(outcome.visible === true)
      })
      .catch(() => {
        // 取不到（桥未就绪等）＝保持 undefined → 门内入口不渲染（fail closed）。
      })
    return () => { cancelled = true }
  }, [refreshCounter, setVisibility])
  return visibility
}
