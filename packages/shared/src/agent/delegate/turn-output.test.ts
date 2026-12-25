import { describe, expect, it } from 'bun:test'
import {
  createTurnOutputState,
  normalizeTrackedPath,
  noteSuccessfulRead,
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

  it('读取口径：只计成功 Read、目录工具不计、路径归一化去尾斜杠', () => {
    const state = createTurnOutputState()
    noteSuccessfulRead(state, 'Read', { file_path: '/ws/a.md' })
    noteSuccessfulRead(state, 'Read', { path: '/ws/b.md/' })
    noteSuccessfulRead(state, 'Read', { file_path: '/ws/a.md' }) // 去重
    noteSuccessfulRead(state, 'Grep', { path: '/ws/dir' }) // 目录不计
    noteSuccessfulRead(state, 'Glob', { path: '/ws/glob-dir' })
    expect([...state.readPaths]).toEqual(['/ws/a.md', '/ws/b.md'])
  })

  it('normalizeTrackedPath：trim＋去尾斜杠', () => {
    expect(normalizeTrackedPath('  /ws/a.md/  ')).toBe('/ws/a.md')
    expect(normalizeTrackedPath('/ws/dir///')).toBe('/ws/dir')
  })
})
