/**
 * POO-578 真机缺口① — startBusReconnectWatch 的判定面单测。
 *
 * 真机实证（2026-12-29 验收实例）：总线 websocket 断线重连后，daemon 照常
 * 收事件（bus.log 有 Event received）但不再投递给已连接的 consumer，Polo
 * 侧零日志零报错、消息静默死亡。监视器读 bus.log 的 disconnect→connected
 * 序列（readLogs 注入，内存驱动）触发换血；启动基线对到当前文件尾，旧会话
 * 历史里的 disconnect 不得误触发；全新守护进程的启动序列（无 disconnect）
 * 也永不触发。
 */
import { describe, expect, test } from 'bun:test'
import { startBusReconnectWatch } from '../connectors/feishu-message-channel'

function eventually(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = (): void => {
      if (check()) { resolve(); return }
      if (Date.now() > deadline) { reject(new Error('eventually: condition not met in time')); return }
      setTimeout(poll, 10)
    }
    poll()
  })
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** A healthy daemon log: startup + consumer + websocket connected, no disconnect. */
const FRESH_DAEMON = [
  '2026/12/29 00:00:38 Bus started for app=cli_x pid=64414 addr=/tmp/polo-lark-x/h/.lark-cli/events/cli_x/bus.sock',
  '2026/12/29 00:00:38 Consumer connected: pid=64372 key="im.message.receive_v1" event_types=["im.message.receive_v1"] first=true',
  '2026/12/29 00:00:39 [SDK] connected to wss://msg-frontier.feishu.cn/ws/v2?fpid=493',
].join('\n')

describe('startBusReconnectWatch (真机缺口①: 重连后投递静默死亡 → 换血)', () => {
  test('全新守护进程日志（Bus started + connected，无 disconnect）永不触发', async () => {
    let fired = 0
    const handle = startBusReconnectWatch({
      home: '/unused',
      onReconnect: () => { fired += 1 },
      intervalMs: 20,
      unrefTimer: false,
      readLogs: () => [{ path: '/bus.log', content: FRESH_DAEMON }],
    })
    await sleep(140)
    handle.stop()
    expect(fired).toBe(0)
  })

  test('启动时文件已含旧会话 disconnect（追加历史）→ 基线首扫不误触发', async () => {
    let fired = 0
    const history = FRESH_DAEMON + '\n2026/12/28 23:32:07 [SDK] disconnected to wss://msg-frontier.feishu.cn/ws/v2?x'
    const handle = startBusReconnectWatch({
      home: '/unused',
      onReconnect: () => { fired += 1 },
      intervalMs: 20,
      unrefTimer: false,
      readLogs: () => [{ path: '/bus.log', content: history }],
    })
    await sleep(140)
    handle.stop()
    expect(fired).toBe(0)
  })

  test('启动后出现 disconnect→connected 序列 → 恰好触发一次；只有 disconnect 不触发', async () => {
    let fired = 0
    let content = FRESH_DAEMON
    const handle = startBusReconnectWatch({
      home: '/unused',
      onReconnect: () => { fired += 1 },
      intervalMs: 20,
      unrefTimer: false,
      readLogs: () => [{ path: '/bus.log', content }],
    })
    await sleep(80) // several quiet ticks consume the baseline
    content += '\n2026/12/29 00:31:00 [SDK ERROR] receive message failed, err: connection reset by peer'
    content += '\n2026/12/29 00:31:00 [SDK] disconnected to wss://msg-frontier.feishu.cn/ws/v2?x'
    await sleep(80)
    expect(fired).toBe(0) // disconnect alone never fires
    content += '\n2026/12/29 00:31:12 [SDK] connected to wss://msg-frontier.feishu.cn/ws/v2?y'
    await eventually(() => fired === 1)
    await sleep(80)
    expect(fired).toBe(1) // exactly once — no refire on the same sequence
    handle.stop()
  })

  test('stop() 之后序列再完整也不触发', async () => {
    let fired = 0
    let content = FRESH_DAEMON + '\n2026/12/29 00:31:00 [SDK] disconnected to wss://x'
    const handle = startBusReconnectWatch({
      home: '/unused',
      onReconnect: () => { fired += 1 },
      intervalMs: 20,
      unrefTimer: false,
      readLogs: () => [{ path: '/bus.log', content }],
    })
    handle.stop()
    content += '\n2026/12/29 00:31:12 [SDK] connected to wss://x'
    await sleep(120)
    expect(fired).toBe(0)
  })
})
