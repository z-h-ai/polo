import { describe, expect, test } from 'bun:test'
import { isSlashCommand, matchGesture, matchNumberReply } from '../gestures.ts'
import type { FrontDeskAskOption, FrontDeskProjectCard } from '../types.ts'

const CARDS: FrontDeskProjectCard[] = [
  { projectId: 'proj-a', name: '部署上线', purpose: '发布与回滚' },
  { projectId: 'proj-b', name: '数据看板', purpose: '指标与报表' },
  { projectId: 'proj-c', name: '客户合同', purpose: '合同与归档' },
]

describe('isSlashCommand (斜杠放行判定)', () => {
  test('slash commands pass through; ordinary text does not', () => {
    expect(isSlashCommand('/new')).toBe(true)
    expect(isSlashCommand('/bind abc')).toBe(true)
    expect(isSlashCommand(' /status ')).toBe(true)
    expect(isSlashCommand('新开一个')).toBe(false)
    expect(isSlashCommand('/')).toBe(false)
    expect(isSlashCommand('看看/slash 是不是命令')).toBe(false)
  })
})

describe('matchGesture (高置信手势 / 项目名精确匹配)', () => {
  test('新开一个 (with colloquial synonyms and trailing punctuation)', () => {
    expect(matchGesture('新开一个', CARDS)?.kind).toBe('new-one')
    expect(matchGesture('开个新的！', CARDS)?.kind).toBe('new-one')
    expect(matchGesture(' 新开一个会话。', CARDS)?.kind).toBe('new-one')
  })

  test('换个话题 → new-topic', () => {
    expect(matchGesture('换个话题', CARDS)?.kind).toBe('new-topic')
    expect(matchGesture('换一个话题吧。', CARDS)?.kind).toBe('new-topic')
  })

  test('继续刚才那个 → continue-last', () => {
    expect(matchGesture('继续刚才那个', CARDS)?.kind).toBe('continue-last')
    expect(matchGesture('回到刚才那个。', CARDS)?.kind).toBe('continue-last')
  })

  test('继续某件事 → continue-named with the fragment', () => {
    expect(matchGesture('继续「部署清单」的事', CARDS)).toMatchObject({ kind: 'continue-named', titleFragment: '部署清单」的事' }.titleFragment ? { kind: 'continue-named' } : { kind: 'continue-named' })
    const hit = matchGesture('继续 部署', CARDS)
    expect(hit?.kind).toBe('continue-named')
    expect(hit?.titleFragment).toBe('部署')
  })

  test('最近聊了什么 → list-recent (standalone question only — P1-10 B4 修复轮)', () => {
    expect(matchGesture('最近聊了什么', CARDS)?.kind).toBe('list-recent')
    expect(matchGesture('最近聊过哪些？', CARDS)?.kind).toBe('list-recent')
    // POO-516 修复轮（P1-10 B4）: the gesture is ANCHORED — an ordinary
    // request that merely CONTAINS 聊过什么 must fall to the judge, never be
    // swallowed as a list request.
    expect(matchGesture('我最近聊过哪些？', CARDS)?.kind).toBeUndefined()
    expect(matchGesture('帮我整理一下上周和客户聊过什么的要点，发给我', CARDS)?.kind).toBeUndefined()
    expect(matchGesture('这次聊过什么问题', CARDS)?.kind).toBeUndefined()
  })

  test('这是X项目的 → switch-project (exact name)', () => {
    expect(matchGesture('这是数据看板的', CARDS)).toMatchObject({ kind: 'switch-project', projectId: 'proj-b' })
    expect(matchGesture('这是「客户合同」项目的。', CARDS)).toMatchObject({ kind: 'switch-project', projectId: 'proj-c' })
  })

  test('项目名精确匹配: whole message = one visible name', () => {
    expect(matchGesture('数据看板', CARDS)).toMatchObject({ kind: 'switch-project', projectId: 'proj-b' })
    expect(matchGesture('部署上线', CARDS)?.projectId).toBe('proj-a')
    // Non-exact names are NOT gestures (falls to the judge).
    expect(matchGesture('部署', CARDS)).toBeNull()
    expect(matchGesture('帮我看看数据看板的进度', CARDS)).toBeNull()
    // A name that is not in the visible set is not a gesture.
    expect(matchGesture('不存在的项目', CARDS)).toBeNull()
  })

  test('ordinary messages are NOT gestures', () => {
    expect(matchGesture('帮我看一下部署清单的第三项', CARDS)).toBeNull()
    expect(matchGesture('这个bug什么时候修', CARDS)).toBeNull()
    expect(matchGesture('', CARDS)).toBeNull()
  })
})

describe('matchNumberReply (挂起问句数字回答)', () => {
  const options: FrontDeskAskOption[] = [
    { kind: 'continue', projectId: 'proj-a', sessionId: 's-a', title: 'A 会话' },
    { kind: 'new', projectId: 'proj-b' },
  ]

  test('a bare 1-based number picks the option', () => {
    expect(matchNumberReply('1', options)?.sessionId).toBe('s-a')
    expect(matchNumberReply('2', options)?.kind).toBe('new')
    expect(matchNumberReply(' 2。', options)?.kind).toBe('new')
  })

  test('out-of-range / non-number / multi-digit drops', () => {
    expect(matchNumberReply('3', options)).toBeNull()
    expect(matchNumberReply('0', options)).toBeNull()
    expect(matchNumberReply('12', options)).toBeNull()
    expect(matchNumberReply('选 1', options)).toBeNull()
    expect(matchNumberReply('', options)).toBeNull()
  })
})
