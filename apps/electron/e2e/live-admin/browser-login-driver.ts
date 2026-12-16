// POO-401：browser-login.ts 与 login.ts 两个旅程共用的假服务驱动——
// origin 解析、pending flow 等待、裁决三个函数（原 browser-login.ts 内联实现）。
// 与 launch.ts 的会话/实例约定一致：状态文件在 <instanceDir>/run/ 下。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep } from './cdp.ts'
import { LiveAdminError } from './launch.ts'

/** 观察端点里一个 pending flow 的形状（lang/authorizeUrl 由 POO-401 加入）。 */
export interface PendingFlow {
  flowId: string
  createdAt: number
  lang: 'zh' | 'en' | null
  authorizeUrl: string | null
}

/** 读本实例 fake-admin 状态文件（launch 写在 <instanceDir>/run/ 下），拿 origin。 */
export function fakeAdminOrigin(instanceDir: string, fakeAdminPid: number | null): string {
  const stateFile = join(instanceDir, 'run', 'fake-admin-state.json')
  if (fakeAdminPid === null || !existsSync(stateFile)) {
    throw new LiveAdminError('NOT_FAKE_ADMIN', '该实例不是假服务模式（没有 fake-admin 状态文件）', 1, '用 launch.ts --fake-admin 起实例。')
  }
  const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { origin?: string; port?: number }
  if (!state.origin || typeof state.port !== 'number' || state.port <= 0) {
    throw new LiveAdminError('SESSION_CORRUPT', `fake-admin 状态文件没有 origin：${stateFile}`, 1)
  }
  return state.origin
}

/** 读 fake-admin 观察端点的当前快照（无 flow 时返回空列表）。 */
async function fetchFlows(origin: string): Promise<PendingFlow[]> {
  return fetch(`${origin}/api/auth/desktop-login/flows`)
    .then((response) => response.json() as Promise<{ flows: PendingFlow[] }>)
    .catch(() => ({ flows: [] as PendingFlow[] }))
    .then((body) => body.flows)
}

/** 点击前的基线快照：此刻已 pending 的 flowId 集合（POO-401 复查修复）。 */
export async function pendingFlowIds(origin: string): Promise<Set<string>> {
  return new Set((await fetchFlows(origin)).map((flow) => flow.flowId))
}

/**
 * 等 fake-admin 出现 pending flow（客户端 init 完成），返回最新一条。
 * `exclude` 传点击前的 `pendingFlowIds()` 快照：cancel 等场景会留下旧的
 * pending flow，不排除的话这里会捞到旧 flow、裁决它而漏掉这次点击铸造的
 * 那条，客户端等不到批准就以 LOGIN_TIMEOUT 收场。
 */
export async function waitForPendingFlow(
  origin: string,
  options: { exclude?: ReadonlySet<string>; timeoutMs?: number } = {},
): Promise<PendingFlow> {
  const { exclude, timeoutMs = 20000 } = options
  const deadline = Date.now() + timeoutMs
  let lastCount = -1
  while (Date.now() < deadline) {
    const flows = await fetchFlows(origin)
    lastCount = flows.length
    const fresh = flows.filter((flow) => !exclude?.has(flow.flowId))
    if (fresh.length > 0) return fresh[fresh.length - 1]
    await sleep(300)
  }
  const stale = exclude?.size ? `，其中 ${exclude.size} 条是点击前的旧 flow` : ''
  throw new LiveAdminError('FLOW_NOT_MINTED', `客户端 ${timeoutMs}ms 内没有铸造新 flow（fake-admin 侧 pending=${lastCount}${stale}）`, 1)
}

/** 扮演「用户在浏览器里点了同意/拒绝」；只绑回环的假服务端点，无鉴权。 */
export async function decide(origin: string, flowId: string, decision: 'approve' | 'deny'): Promise<void> {
  const response = await fetch(`${origin}/api/auth/desktop-login/decide`, {
    method: 'POST',
    body: JSON.stringify({ flowId, decision }),
  })
  if (!response.ok) {
    throw new LiveAdminError('DECIDE_FAILED', `裁决端点 ${response.status}：${await response.text().catch(() => '')}`, 1)
  }
}
