/**
 * POO-666 验收条件 4 — polo-evidence：diag 成功/失败事件、连接记录含 owner.source、
 * session needle 定位、出站条目归属会话。（665 图片落盘定位的布局用例在 U8 钉死补。）
 */
import { describe, expect, it } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assistantReplyAfterNeedle,
  connectDiagVerdict,
  countAssistantRepliesAfterNeedle,
  findFeishuRow,
  findUserNeedleHit,
  listSessionFiles,
  locateSessionImage,
  matchOutboundForReply,
  ownerSource,
  reactionDiagNotes,
  readConnectorRows,
  readDiagEvents,
  readOutboundLog,
  readOutboundLogAcrossWorkspaces,
  userRecordQuotes,
} from './polo-evidence.ts'
import { expectedTextPrefix } from './naming.ts'

const poloFixtures = join(fileURLToPath(import.meta.url), '..', '..', 'fixtures', 'polo')
const diagOk = join(poloFixtures, 'diag-connect-ok.log')
const diagCancel = join(poloFixtures, 'diag-guard-cancel.log')

describe('diag 判定（排除 user_cancelled）', () => {
  it('成功事件：started 后 finished ok:true 且 reason 缺失 → ok', () => {
    const events = readDiagEvents([diagOk])
    const v = connectDiagVerdict(events)
    expect(v.ok).toBe(true)
    expect(v.reason).toBeNull()
    expect(v.finishedTs).toBe('2026-12-31T14:30:31.000Z')
  })

  it('守卫取消：ok:true 带 reason=user_cancelled → 不算成功', () => {
    const events = readDiagEvents([diagCancel])
    const v = connectDiagVerdict(events)
    expect(v.ok).toBe(false)
    expect(v.reason).toBe('user_cancelled')
    expect(v.detail).toContain('user_cancelled')
  })

  it('无 started / 无 finished 分流', () => {
    expect(connectDiagVerdict([]).ok).toBe(false)
    expect(connectDiagVerdict([{ ts: 't', event: 'other' }]).detail).toContain('connector_connect_started')
    const onlyStart = connectDiagVerdict([{ ts: 't', event: 'connector_connect_started', connector: 'feishu' }])
    expect(onlyStart.ok).toBe(false)
    expect(onlyStart.detail).toContain('未结算')
  })

  it('坏行跳过；reaction 旁证记录不参与判定但可列出', () => {
    const events = readDiagEvents([diagOk])
    expect(events.length).toBe(4)
    const notes = reactionDiagNotes(events)
    expect(notes).toHaveLength(1)
    expect(String(notes[0]!.event).toLowerCase()).toContain('reaction')
  })
})

describe('连接记录（connector-record.json）', () => {
  it('摊平行含 owner.source=connect_identity（663 前提检查面）', () => {
    const rows = readConnectorRows(poloFixtures)
    const feishu = findFeishuRow(rows, 'sp_fixture_space')
    expect(feishu).not.toBeNull()
    expect(feishu!.row.status).toBe('connected')
    expect(ownerSource(feishu)).toBe('connect_identity')
    expect(feishu!.row.messaging?.state).toBe('ready')
  })

  it('非夹具空间/空目录不命中', () => {
    const rows = readConnectorRows(poloFixtures)
    expect(findFeishuRow(rows, 'sp_other')).toBeNull()
    expect(readConnectorRows('/nonexistent-poo666')).toEqual([])
  })
})

describe('session.jsonl needle 定位与回复（workspaces 布局样本）', () => {
  const sessions = listSessionFiles(join(poloFixtures, 'workspaces'))

  it('布局扫描：workspaces/<ws>/project-sessions/<p>/sessions/<id>/session.jsonl', () => {
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.sessionId).toBe('ses_t1_sample')
    expect(sessions[0]!.sessionFile).toContain(join('project-sessions', 'demo-project', 'sessions'))
  })

  it('到达判定：T1 needle 命中 user 记录；afterMs 过滤生效', () => {
    const hit = findUserNeedleHit(sessions, 'POO666-T1')
    expect(hit).not.toBeNull()
    expect(hit!.record.content).toContain('请输出 1 到 20')
    // afterMs 卡在 T1（1798897860000）之前 → 仍命中；卡在 T1 之后 → 该 needle 无命中。
    expect(findUserNeedleHit(sessions, 'POO666-T1', { afterMs: 1798897800000 })).not.toBeNull()
    expect(findUserNeedleHit(sessions, 'POO666-T1', { afterMs: 1798897900000 })).toBeNull()
  })

  it('送达 Polo 侧：needle 同会话 assistant 回复全文 + 前 16 字符前缀', () => {
    const hit = findUserNeedleHit(sessions, 'POO666-T1')!
    const reply = assistantReplyAfterNeedle(hit!.sessionFile, hit!.sessionId, 'POO666-T1')
    expect(reply).not.toBeNull()
    expect(reply!.replyText.startsWith('悟知的Polo AI › 飞书')).toBe(true)
    expect(reply!.replyText).toContain('20')
    // 16 码元边界：15 字符标题行 + 换行 → 恰 16。
    expect(expectedTextPrefix(reply!.replyText)).toBe('悟知的Polo AI › 飞书\n')
  })

  it('ACC-03 一次办成：needle 后恰一条 assistant（样本=2 条 user 场景下 T1 后 1 条）', () => {
    expect(countAssistantRepliesAfterNeedle(sessions[0]!.sessionFile, 'POO666-T1：请输出')).toBe(1)
    expect(countAssistantRepliesAfterNeedle(sessions[0]!.sessionFile, 'POO666-T3')).toBe(1)
    expect(countAssistantRepliesAfterNeedle(sessions[0]!.sessionFile, 'POO666-NOPE')).toBe(-1)
  })

  it('ACC-04：user 记录以「引用了：」起头且含被引用文本', () => {
    const records = readSessionRecordsFor(sessions[0]!.sessionFile)
    const quote = records.find((r) => r.role === 'user' && String(r.content ?? '').startsWith('引用了：'))
    expect(quote).toBeDefined()
    expect(userRecordQuotes(quote!, '悟知的Polo AI › 飞书')).toBe(true)
    expect(userRecordQuotes(quote!, '完全无关文本')).toBe(false)
    expect(userRecordQuotes({ role: 'user', content: '普通消息 引用了：伪装' }, '伪装')).toBe(false)
  })
})

// readSessionRecords 未导出的局部辅助（测试内复刻同一解析口径）。
import { readFileSync } from 'node:fs'
function readSessionRecordsFor(file: string): Array<{ role?: string; content?: string }> {
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as { role?: string; content?: string })
}

describe('outbound 送达判定（outbound-messages.json）', () => {
  const log = readOutboundLog(poloFixtures)

  it('读出平台分桶（lark 2 条 + wecom 1 条）', () => {
    expect(log.get('lark')).toHaveLength(2)
    expect(log.get('wecom')).toHaveLength(1)
  })

  it('送达：sessionId 与 textPrefix（前 16 字符逐字）双匹配', () => {
    const reply = '悟知的Polo AI › 飞书\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20'
    const m = matchOutboundForReply(log.get('lark')!, { sessionId: 'ses_t1_sample', replyText: reply })
    expect(m.matched).toBe(true)
    expect(m.entry!.messageId).toBe('om_sample_0001')
  })

  it('不匹配分流：会话不符 / 前缀不符 / afterMs 过滤', () => {
    const logEntries = log.get('lark')!
    const wrongSession = matchOutboundForReply(logEntries, { sessionId: 'ses_other', replyText: 'x' })
    expect(wrongSession.matched).toBe(false)
    expect(wrongSession.detail).toContain('无 sessionId')
    const wrongPrefix = matchOutboundForReply(logEntries, { sessionId: 'ses_t1_sample', replyText: '完全不同的回复文本' })
    expect(wrongPrefix.matched).toBe(false)
    expect(wrongPrefix.detail).toContain('textPrefix')
    const afterFilter = matchOutboundForReply(logEntries, { sessionId: 'ses_t1_sample', replyText: '悟知的Polo AI › 飞书\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20', afterMs: 1798898000000 })
    // afterMs 过滤后只剩 om_sample_0002（prefix "20"），与 T1 期望前缀不等。
    expect(afterFilter.matched).toBe(false)
  })

  it('缺文件/坏形状返回空表', () => {
    expect(readOutboundLog('/nonexistent-poo666').size).toBe(0)
  })

  it('U8 校准：跨工作区聚合（通道网关工作区＋会话工作区分文件合并）', () => {
    const root = join(poloFixtures, 'outbound-multi-ws')
    mkdirSync(join(root, 'ws-channel', 'messaging'), { recursive: true })
    mkdirSync(join(root, 'ws-session', 'messaging'), { recursive: true })
    writeFileSync(
      join(root, 'ws-channel', 'messaging', 'outbound-messages.json'),
      JSON.stringify({ platforms: { lark: [{ platform: 'lark', messageId: 'om-route-1', sessionId: 'ses-x', at: 100, textPrefix: '路由工作区投递' }] } }),
    )
    writeFileSync(
      join(root, 'ws-session', 'messaging', 'outbound-messages.json'),
      JSON.stringify({ platforms: { lark: [{ platform: 'lark', messageId: 'om-sess-1', sessionId: 'ses-x', at: 200, textPrefix: '会话工作区投递' }] } }),
    )
    const merged = readOutboundLogAcrossWorkspaces(root)
    expect(merged.get('lark')).toHaveLength(2)
    // 送达匹配：跨网关场景里 sessionId 相同、两个工作区的条目都可命中
    const m = matchOutboundForReply(merged.get('lark')!, { sessionId: 'ses-x', replyText: '路由工作区投递' })
    expect(m.matched).toBe(true)
    rmSync(root, { recursive: true, force: true })
  })
})

describe('图片落盘定位（655/665 形状通用定位器；布局用例 U8 钉死）', () => {
  it('按扩展名 + 魔数命中（合成 PNG 头）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poo666-img-'))
    try {
      mkdirSync(join(dir, 'files'), { recursive: true })
      // PNG 魔数开头 + 足够长度的假文件。
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(128, 1)])
      writeFileSync(join(dir, 'files', 'sample.png'), png)
      writeFileSync(join(dir, 'files', 'notes.txt'), '不是图片')
      const r = locateSessionImage(dir)
      expect(r.found).toBe(true)
      expect(r.magicExt).toBe('png')
      expect(r.file).toBe(join(dir, 'files', 'sample.png'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('扩展名是图片但魔数不对 → 不算命中（伪造扩展不吃）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poo666-img-'))
    try {
      writeFileSync(join(dir, 'fake.png'), Buffer.alloc(200, 0x41))
      const r = locateSessionImage(dir)
      expect(r.found).toBe(false)
      expect(r.candidates).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
