/**
 * POO-552 (U1) — gateway copy resolver.
 *
 * Covers the fallback contract (no resolver / missing key / faulting
 * resolver → zh-Hans literal) and the locale completeness gate: all seven
 * locales carry the same nine `messagingMedia.*` keys, and the zh-Hans
 * locale values stay byte-identical with the module's fallback literals
 * (Plan 附录 B 逐字) so the two tables cannot drift.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  attachmentCopy,
  setAttachmentCopyResolver,
} from './attachment-copy'

const LOCALES_DIR = join(import.meta.dir, '../../shared/src/i18n/locales')
const LOCALES = ['de', 'en', 'es', 'hu', 'ja', 'pl', 'zh-Hans'] as const

const MEDIA_KEYS = [
  'messagingMedia.archiveFailed',
  'messagingMedia.archiveSkippedNoProject',
  'messagingMedia.archiveSkippedTooLarge',
  'messagingMedia.archived',
  'messagingMedia.archivedRenamed',
  'messagingMedia.inboundDownloadFailed',
  'messagingMedia.inboundTooLarge',
  'messagingMedia.ingestFailed',
  'messagingMedia.outboundUnsupportedType',
  // POO-665 U0: quote-forward lines + unsupported-kind sentences.
  'messagingMedia.quoteLine',
  'messagingMedia.quoteLineFile',
  'messagingMedia.quoteLineImage',
  'messagingMedia.quoteLineUnavailable',
  'messagingMedia.unsupportedOther',
  'messagingMedia.unsupportedSticker',
  'messagingMedia.unsupportedVideo',
  'messagingMedia.unsupportedVoice',
] as const

afterEach(() => {
  setAttachmentCopyResolver(null)
})

describe('attachmentCopy without an injected resolver', () => {
  it('renders the zh-Hans literal for every key, interpolating provided params', () => {
    expect(
      attachmentCopy('messagingMedia.inboundTooLarge', {
        platform: '飞书',
        limit: '30MB',
        kind: '文件',
      }),
    ).toBe('飞书不支持超过 30MB 的文件，这份没有接收，请压缩后再发。')
    expect(
      attachmentCopy('messagingMedia.archived', {
        project: '合同归档',
        name: '报价单.pdf',
      }),
    ).toBe('已归档到项目「合同归档」：报价单.pdf')
    expect(
      attachmentCopy('messagingMedia.outboundUnsupportedType', {
        platform: '飞书',
        ext: '.exe',
      }),
    ).toBe('飞书不支持发送 .exe 格式的文件。')
    // POO-665 U0 — the new quote lines interpolate, the unsupported
    // sentences are fixed literals.
    expect(attachmentCopy('messagingMedia.quoteLine', { text: '帮我把这张表整理成文档' })).toBe(
      '引用了：帮我把这张表整理成文档',
    )
    expect(attachmentCopy('messagingMedia.quoteLineFile', { name: '报价.xlsx' })).toBe(
      '引用了：文件「报价.xlsx」',
    )
    expect(attachmentCopy('messagingMedia.quoteLineImage')).toBe('引用了：一张图片')
    expect(attachmentCopy('messagingMedia.quoteLineUnavailable')).toBe('引用了：一条没能取回的消息')
    expect(attachmentCopy('messagingMedia.unsupportedVoice')).toBe(
      '语音我还没法听，发文字、图片或文件给我吧。',
    )
    expect(attachmentCopy('messagingMedia.unsupportedVideo')).toBe(
      '视频我还没法看，发文字、图片或文件给我吧。',
    )
    expect(attachmentCopy('messagingMedia.unsupportedSticker')).toBe(
      '表情包我还没法看，发文字、图片或文件给我吧。',
    )
    expect(attachmentCopy('messagingMedia.unsupportedOther')).toBe(
      '这种消息我还没法看，发文字、图片或文件给我吧。',
    )
    for (const key of MEDIA_KEYS) {
      expect(attachmentCopy(key)).not.toBe(key)
      expect(attachmentCopy(key).length).toBeGreaterThan(0)
    }
  })

  it('leaves placeholders for unprovided params untouched (i18next default)', () => {
    expect(attachmentCopy('messagingMedia.inboundTooLarge', { limit: '30MB' })).toBe(
      '{{platform}}不支持超过 30MB 的{{kind}}，这份没有接收，请压缩后再发。',
    )
  })

  it('returns an unknown key unchanged — a programming error worth surfacing', () => {
    expect(attachmentCopy('messagingMedia.notAKey')).toBe('messagingMedia.notAKey')
  })
})

describe('attachmentCopy with an injected resolver', () => {
  it('uses the resolver result as-is (resolver owns interpolation)', () => {
    setAttachmentCopyResolver((key, params) =>
      key === 'messagingMedia.inboundTooLarge'
        ? `${params?.platform} rejects ${params?.kind} over ${params?.limit}`
        : null,
    )
    expect(
      attachmentCopy('messagingMedia.inboundTooLarge', {
        platform: 'Feishu',
        limit: '30MB',
        kind: 'files',
      }),
    ).toBe('Feishu rejects files over 30MB')
  })

  it('falls back to the zh-Hans literal when the resolver misses the key', () => {
    setAttachmentCopyResolver(() => null)
    expect(
      attachmentCopy('messagingMedia.ingestFailed', { name: '报告.docx' }),
    ).toBe('报告.docx没能保存进会话，这次只让助手读取了一下。')
    setAttachmentCopyResolver(() => undefined)
    expect(
      attachmentCopy('messagingMedia.inboundDownloadFailed', {
        platform: 'Telegram',
        kind: '文件',
      }),
    ).toBe('Telegram上的文件没能下载下来，没有接收，请重发一次。')
    setAttachmentCopyResolver(() => '')
    expect(
      attachmentCopy('messagingMedia.archiveSkippedNoProject', { name: 'notes.md' }),
    ).toBe('当前会话没有关联项目，notes.md只保留在会话里。')
  })

  it('falls back to the zh-Hans literal when the resolver throws', () => {
    setAttachmentCopyResolver(() => {
      throw new Error('i18n runtime gone')
    })
    expect(attachmentCopy('messagingMedia.archived', { project: 'P', name: 'n' })).toBe(
      '已归档到项目「P」：n',
    )
  })

  it('returns to the zh-Hans fallback after the resolver is cleared', () => {
    setAttachmentCopyResolver(() => 'resolved')
    expect(attachmentCopy('messagingMedia.archived')).toBe('resolved')
    setAttachmentCopyResolver(null)
    expect(
      attachmentCopy('messagingMedia.archiveSkippedTooLarge', {
        name: 'big.mp4',
        limit: '200MB',
      }),
    ).toBe('big.mp4超过项目资料库单文件上限（200MB），只保留在会话里。')
  })
})

describe('messagingMedia locale completeness (seven locales)', () => {
  const tables = Object.fromEntries(
    LOCALES.map((lang) => [
      lang,
      JSON.parse(readFileSync(join(LOCALES_DIR, `${lang}.json`), 'utf-8')) as Record<
        string,
        string
      >,
    ]),
  ) as Record<(typeof LOCALES)[number], Record<string, string>>

  it('has all seventeen keys in every locale with non-empty values', () => {
    for (const lang of LOCALES) {
      for (const key of MEDIA_KEYS) {
        const value = tables[lang][key]
        expect(value).toBeDefined()
        expect(typeof value === 'string' && value.length > 0).toBe(true)
      }
    }
  })

  it('carries no extra messagingMedia keys beyond the planned seventeen', () => {
    for (const lang of LOCALES) {
      const keys = Object.keys(tables[lang]).filter((k) => k.startsWith('messagingMedia.'))
      expect(keys.sort()).toEqual([...MEDIA_KEYS].sort())
    }
  })

  it('keeps the zh-Hans fallback literals byte-identical with zh-Hans.json', () => {
    for (const key of MEDIA_KEYS) {
      const expected = tables['zh-Hans'][key]
      if (expected === undefined) throw new Error(`zh-Hans.json is missing ${key}`)
      expect(attachmentCopy(key)).toBe(expected)
    }
  })
})
