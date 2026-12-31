/** POO-666 验收条件 1 — naming：标记/机器人名/四条文案与期望值逐字固定。 */
import { describe, expect, it } from 'bun:test'
import {
  MARKER_PREFIX,
  T1_EXPECTED_CONTAINS,
  T1_NEEDLE,
  T1_TEXT,
  T2_EXPECTED_CONTAINS,
  T2_NEEDLE,
  T2_TEXT,
  T3_EXPECTED_CONTAINS,
  T3_NEEDLE,
  T3_TEXT,
  T4_EXPECTED_CONTAINS,
  T4_NEEDLE,
  T4_TEXT,
  botName,
  expectedTextPrefix,
  fullMarker,
  isMarkedName,
  nameHasFullMarker,
  needleOf,
  OUTBOUND_TEXT_PREFIX_CHARS,
  prefillLooksLikePoloAi,
  REACTION_AFTER_REPLY_MS,
  SAMPLE_IMAGE,
  SOURCE_LINE_SEPARATOR,
} from './naming.ts'

describe('naming: 标记', () => {
  it('完整标记形如 POO666-<YYMMDD>-<HHMM>', () => {
    // 2026-12-31 14:30 本地时区 → POO666-261231-1430
    const marker = fullMarker(new Date(2026, 11, 31, 14, 30))
    expect(marker).toBe('POO666-261231-1430')
  })

  it('分钟/月/时均补零', () => {
    expect(fullMarker(new Date(2027, 0, 5, 3, 7))).toBe('POO666-270105-0307')
  })

  it('标记以前缀开头且前缀常量逐字为 POO666-', () => {
    expect(MARKER_PREFIX).toBe('POO666-')
    expect(fullMarker(new Date(2026, 5, 1, 0, 0)).startsWith(MARKER_PREFIX)).toBe(true)
  })

  it('isMarkedName 认前缀即算（孤儿识别口径）', () => {
    expect(isMarkedName('悟知的Polo AI POO666-251201-0900')).toBe(true)
    expect(isMarkedName('悟知的Polo AI')).toBe(false)
    expect(isMarkedName('wow飞书cli')).toBe(false)
  })

  it('nameHasFullMarker 只认本 run 完整标记', () => {
    const marker = 'POO666-261231-1430'
    expect(nameHasFullMarker(`悟知的Polo AI ${marker}`, marker)).toBe(true)
    // 上一轮的同前缀标记不算本 run 的。
    expect(nameHasFullMarker('悟知的Polo AI POO666-251201-0900', marker)).toBe(false)
  })

  it('机器人名＝预填值 + 空格 + 完整标记', () => {
    expect(botName('悟知的Polo AI', 'POO666-261231-1430')).toBe('悟知的Polo AI POO666-261231-1430')
  })

  it('prefillLooksLikePoloAi：663 前提检查', () => {
    expect(prefillLooksLikePoloAi('悟知的Polo AI')).toBe(true)
    expect(prefillLooksLikePoloAi('随便一个名字')).toBe(false)
    expect(prefillLooksLikePoloAi('')).toBe(false)
  })
})

describe('naming: 四条文案逐字固定', () => {
  it('T1/T2/T3/T4 逐字', () => {
    expect(T1_TEXT).toBe('POO666-T1：请输出 1 到 20 的整数，每行一个，不要其他文字。')
    expect(T2_TEXT).toBe('POO666-T2：图里的四位数字是什么？只回复数字。')
    expect(T3_TEXT).toBe('POO666-T3：我引用的这段内容最后一个数字是多少？只回复数字。')
    expect(T4_TEXT).toBe('POO666-T4：请原样回复 POO666-FIXED-OK')
  })

  it('期望值逐字固定', () => {
    expect(T1_EXPECTED_CONTAINS).toBe('20')
    expect(T2_EXPECTED_CONTAINS).toBe('7341')
    expect(T3_EXPECTED_CONTAINS).toBe('20')
    expect(T4_EXPECTED_CONTAINS).toBe('POO666-FIXED-OK')
  })

  it('needle 是文案的 POO666-T<n> 前缀', () => {
    expect(needleOf(T1_TEXT)).toBe(T1_NEEDLE)
    expect(needleOf(T2_TEXT)).toBe(T2_NEEDLE)
    expect(needleOf(T3_TEXT)).toBe(T3_NEEDLE)
    expect(needleOf(T4_TEXT)).toBe(T4_NEEDLE)
    expect(T1_NEEDLE).toBe('POO666-T1')
    expect(() => needleOf('没有锚点前缀的句子')).toThrow()
  })

  it('来源行分隔符与观测窗口常量', () => {
    expect(SOURCE_LINE_SEPARATOR).toBe(' › ')
    expect(REACTION_AFTER_REPLY_MS).toBe(3_000)
  })
})

describe('naming: 出站前缀与样本图', () => {
  it('textPrefix 镜像常量为 16 且前缀取 trim 后前 16 字符（逐字相等判据）', () => {
    expect(OUTBOUND_TEXT_PREFIX_CHARS).toBe(16)
    const reply = '  POO666-T1 的回复：1\n2\n3\n…\n20  '
    expect(expectedTextPrefix(reply)).toBe(reply.trim().slice(0, 16))
    // 恰好 16 字符的边界。
    expect(expectedTextPrefix('0123456789abcdefXYZ')).toBe('0123456789abcdef')
    // 中文按码元计（JS string slice，与 gateway 侧同口径）。
    expect(expectedTextPrefix('这是一段超过十六个字符的中文回复文本，用于前缀比对')).toHaveLength(16)
  })

  it('样本图规格固定', () => {
    expect(SAMPLE_IMAGE.width).toBe(320)
    expect(SAMPLE_IMAGE.height).toBe(160)
    expect(SAMPLE_IMAGE.digitsText).toBe('7341')
    expect(SAMPLE_IMAGE.watermarkText).toBe('POO666')
    expect(SAMPLE_IMAGE.fileName).toBe('poo666-sample.png')
  })
})
