import { describe, expect, it } from 'bun:test'
import {
  bashReadPaths,
  createTurnOutputState,
  delegateSettlementDelivered,
  normalizeTrackedPath,
  noteReadishObservation,
  noteSuccessfulWrite,
  substantialOutputMet,
  writtenContentBytes,
} from './turn-output.ts'

/**
 * POO-534 — 回合产出记账（三轮阻塞修正后）：以 Pi SDK 0.73.1 的真实入参
 * 形状为主——`edit` 是 `path + edits[{oldText,newText}]`（兼容顶层
 * `newText`），`new_string` 只是 Claude 形状的兼容分支。正例与 NP-16 的
 * 一行小改都按真实形状喂。
 */

describe('POO-534 — 回合产出记账 (turn-output)', () => {
  it('Write：content 字节数（UTF-8）', () => {
    expect(writtenContentBytes('Write', { content: 'alpha' })).toBe(5)
    expect(writtenContentBytes('Write', { content: '😀😀' })).toBe(8)
    expect(writtenContentBytes('Write', {})).toBe(0)
  })

  it('Edit（Pi 真实形状）：edits[].newText 之和', () => {
    expect(writtenContentBytes('Edit', { path: 'a.md', edits: [{ oldText: 'x', newText: 'c'.repeat(3000) }] })).toBe(3000)
    expect(writtenContentBytes('Edit', {
      path: 'a.md',
      edits: [
        { oldText: 'x', newText: 'c'.repeat(3000) },
        { oldText: 'y', newText: 'c'.repeat(3000) },
      ],
    })).toBe(6000)
  })

  it('Edit：顶层 newText 兼容；new_string（Claude 形状）兼容；两种形状共存时相加', () => {
    expect(writtenContentBytes('Edit', { path: 'a.md', newText: 'c'.repeat(100) })).toBe(100)
    expect(writtenContentBytes('Edit', { path: 'a.md', new_string: 'c'.repeat(100) })).toBe(100)
    expect(writtenContentBytes('Edit', { edits: [{ oldText: 'x', newText: 'c'.repeat(50) }], newText: 'c'.repeat(100) })).toBe(150)
  })

  it('MultiEdit：edits[] 内 newText/new_string 之和', () => {
    expect(writtenContentBytes('MultiEdit', { edits: [{ newText: 'c'.repeat(10) }, { new_string: 'c'.repeat(5) }] })).toBe(15)
  })

  it('NP-16（真实形状）：≥4KB 文件一行小改只计 1 字节——不过门槛；5×3000 字符 edit 过门槛', () => {
    const state = createTurnOutputState()
    noteSuccessfulWrite(state, 'Edit', { path: 'big.md', edits: [{ oldText: 'a', newText: 'b' }] })
    expect(state.writtenBytesTotal).toBe(1)
    expect(substantialOutputMet(state, 4096)).toBe(false)
    for (let index = 0; index < 5; index++) {
      noteSuccessfulWrite(state, 'Edit', { path: 'big.md', edits: [{ oldText: 'old', newText: 'c'.repeat(3000) }] })
    }
    expect(state.writtenBytesTotal).toBe(1 + 15_000)
    expect(substantialOutputMet(state, 4096)).toBe(true)
  })

  it('generate_app 直接过门槛；失败写入不计', () => {
    const state = createTurnOutputState()
    expect(substantialOutputMet(state, 4096)).toBe(false)
    state.generateAppCalled = true
    expect(substantialOutputMet(state, 4096)).toBe(true)
    const failed = createTurnOutputState()
    // isError 的写入由调用方拦截（noteSuccessfulWrite 只在成功时调用）；
    // 这里钉：无成功观察即无字节。
    expect(failed.writtenBytesTotal).toBe(0)
  })

  it('读取口径（MS-01 修正）：Read/Ls/Bash 读动词计数；Grep/Glob 不计；路径归一化', () => {
    const state = createTurnOutputState()
    noteReadishObservation(state, 'Read', { file_path: '/ws/a.md' })
    noteReadishObservation(state, 'Read', { path: '/ws/b.md/' })
    noteReadishObservation(state, 'Read', { file_path: '/ws/a.md' }) // 去重
    noteReadishObservation(state, 'Ls', { path: '/ws/contracts' }) // 目录计（真机模型用 Ls 开路读批）
    noteReadishObservation(state, 'Bash', { command: 'cat /ws/contracts/劳动合同-01.md /ws/contracts/劳动合同-02.md' })
    noteReadishObservation(state, 'Bash', { command: 'head -20 /ws/contracts/劳动合同-03.md' })
    noteReadishObservation(state, 'Bash', { command: 'npm install left-pad' }) // 非读动词：不计
    noteReadishObservation(state, 'Grep', { path: '/ws/dir' }) // 搜索不计
    noteReadishObservation(state, 'Glob', { path: '/ws/glob-dir' })
    expect(state.readPaths.has('/ws/a.md')).toBe(true)
    expect(state.readPaths.has('/ws/b.md')).toBe(true)
    expect(state.readPaths.has('/ws/contracts')).toBe(true)
    expect(state.readPaths.has('/ws/contracts/劳动合同-01.md')).toBe(true)
    expect(state.readPaths.has('/ws/contracts/劳动合同-02.md')).toBe(true)
    expect(state.readPaths.has('/ws/contracts/劳动合同-03.md')).toBe(true)
    expect(state.readPaths.size).toBe(6)
  })

  it('normalizeTrackedPath：trim＋去尾斜杠', () => {
    expect(normalizeTrackedPath('  /ws/a.md/  ')).toBe('/ws/a.md')
    expect(normalizeTrackedPath('/ws/dir///')).toBe('/ws/dir')
  })
})

describe('POO-534 — bashReadPaths（MS-01 口径）', () => {
  it('读动词切段提取：&& 复合、旗标跳过、路径形参数', () => {
    expect(bashReadPaths('cat a.md b.md')).toEqual(['a.md', 'b.md'])
    expect(bashReadPaths('cd /ws && head -20 contracts/c.md | wc -l')).toEqual(['contracts/c.md']) // cd 是导航，不是读取
    expect(bashReadPaths('npm install left-pad')).toEqual([])
    expect(bashReadPaths("grep -n '甲方' '劳动合同-01.md'")).toEqual(['劳动合同-01.md'])
    expect(bashReadPaths('cat ~/.polo/config.json ../report.md')).toEqual(['~/.polo/config.json', '../report.md'])
  })
})

/**
 * F1（POO-534 真机 smoke-final）— delegate 结算信封的「成功交回」判读：
 * 结算沿同一条工具结果带回（isError=false），no_output / cancelled /
 * timed_out 不得记为已调用（否则整轮压制出场① nudge——coral-thunder 坏
 * 路径）；信封不可辨识时保守按已调用（维持旧行为）。
 */
describe('POO-534 F1 — delegateSettlementDelivered', () => {
  it('completed / partial：成功交回 → true', () => {
    expect(delegateSettlementDelivered(JSON.stringify({ ok: true, result: { status: 'completed', progress: { done: 1, total: 1 } } }))).toBe(true)
    expect(delegateSettlementDelivered(JSON.stringify({ ok: true, result: { status: 'partial', progress: { done: 2, total: 5 } } }))).toBe(true)
  })

  it('no_output / cancelled / timed_out：未交回 → false（nudge 保持可触发）', () => {
    expect(delegateSettlementDelivered(JSON.stringify({ ok: true, result: { status: 'no_output', progress: { done: 0, total: 1 } } }))).toBe(false)
    expect(delegateSettlementDelivered(JSON.stringify({ ok: true, result: { status: 'cancelled' } }))).toBe(false)
    expect(delegateSettlementDelivered(JSON.stringify({ ok: true, result: { status: 'timed_out' } }))).toBe(false)
  })

  it('信封级失败（ok:false）→ false', () => {
    expect(delegateSettlementDelivered(JSON.stringify({ ok: false, error: 'delegate transport is not available' }))).toBe(false)
  })

  it('信封不可辨识（非 JSON / 无 status / undefined）→ 保守 true（维持旧行为）', () => {
    expect(delegateSettlementDelivered('Running delegate...')).toBe(true)
    expect(delegateSettlementDelivered(JSON.stringify({ ok: true, result: { progress: { done: 1, total: 1 } } }))).toBe(true)
    expect(delegateSettlementDelivered(undefined)).toBe(true)
    expect(delegateSettlementDelivered('null')).toBe(true)
  })
})
