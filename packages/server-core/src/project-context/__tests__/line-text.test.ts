import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtemp, rm, rename, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  getProjectFileLineText,
  resetProjectContextLineTextCacheForTests,
  setProjectContextLineTextConverterForTests,
} from '../line-text'
import { enqueueDocumentTextConversion, EXTRACT_DOCUMENT_TEXT_LIMITS } from '../../handlers/rpc/document-text-runner'

/**
 * POO-376 — the line tools' plain-text cache (project-context/line-text.ts).
 *
 * Covered here: the (record path, version) keying (PFL-04 — a version change
 * re-converts, a same-version hit does not), the same-version staleness guard
 * (an in-place edit invalidates via a REAL second write, and a rename-over
 * replacement invalidates structurally via the inode), strict UTF-8 decoding
 * (non-UTF-8 plain text answers null — review P2-1), the byte-ceiling
 * pre-check (an oversized file answers null before any read/queue — review
 * P1-5), racing same-key misses merging into one load with failed loads
 * clearing their in-flight entry (review P1-3b), the 32-entry LRU cap
 * covering a full full-library sweep (review P1-3a), the REAL runner path
 * (a binary file enqueues through the shared document-text queue, plain text
 * does not — review 测试缺口 2), and line splitting.
 *
 * The converter runs through the test seam — under bun test the real worker
 * chunk does not exist, and the seam is the sanctioned way to observe how
 * often the conversion step runs.
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/project-context/__tests__/line-text.test.ts`
 */

const LOGGER = { info() {}, warn() {}, error() {}, debug() {} }

let tempDir: string

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), 'pc-line-text-'))
  resetProjectContextLineTextCacheForTests()
})

afterEach(async () => {
  resetProjectContextLineTextCacheForTests()
  await rm(tempDir, { recursive: true, force: true })
})

describe('getProjectFileLineText — plain-text files', () => {
  it('reads a .txt file directly and splits lines (CRLF normalized, no phantom tail)', async () => {
    const filePath = path.join(tempDir, '教材.txt')
    await writeFile(filePath, '第一行\n第二行\r\n第三行\n', 'utf8')
    // If the module ever routed plain text through the converter step, this
    // throwing seam would turn the answer into null — the direct read shows.
    setProjectContextLineTextConverterForTests(async () => {
      throw new Error('plain text must not reach the converter')
    })
    const text = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(text).not.toBeNull()
    expect(text!.totalLines).toBe(3)
    expect(text!.lines).toEqual(['第一行', '第二行', '第三行'])
  })

  it('caps the direct read at the conversion character budget', async () => {
    const filePath = path.join(tempDir, 'huge.md')
    const longBody = `${'字'.repeat(2_100_000)}\n`
    await writeFile(filePath, longBody, 'utf8')
    const text = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(text).not.toBeNull()
    expect(text!.truncated).toBe(true)
    expect(text!.totalLines).toBe(1)
    expect((text!.lines[0] as string).length).toBeLessThanOrEqual(2_000_000)
  })

  it('answers null for a NON-UTF-8 plain text (review P2-1 — no mojibake view)', async () => {
    const filePath = path.join(tempDir, 'gbk.txt')
    // GBK bytes for 你好 — invalid UTF-8: strict decoding throws, the module
    // answers null (the caller counts the file as skipped), never a garbled
    // "searched" body.
    await writeFile(filePath, Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))
    const text = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(text).toBeNull()
    // The same bytes prefixed with a valid UTF-8 BOM would be no better —
    // but a VALID UTF-8 file with the same shape still reads:
    const utf8Path = path.join(tempDir, 'utf8.txt')
    await writeFile(utf8Path, '你好', 'utf8')
    const ok = await getProjectFileLineText({ path: utf8Path, version: 1, logger: LOGGER })
    expect(ok!.lines).toEqual(['你好'])
  })

  it('answers null for an oversized file BEFORE any read or queue (review P1-5)', async () => {
    const filePath = path.join(tempDir, '巨大.docx')
    await writeFile(filePath, '0123456789ABCDEF', 'utf8')
    setProjectContextLineTextConverterForTests(async () => {
      throw new Error('an oversized file must never reach the converter')
    })
    const realMaxBytes = EXTRACT_DOCUMENT_TEXT_LIMITS.maxBytes
    EXTRACT_DOCUMENT_TEXT_LIMITS.maxBytes = 8
    try {
      const over = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
      expect(over).toBeNull()
      // The SAME gate at the same stat lets a small file through normally —
      // it is a size pre-check, not a blanket refusal. (A PLAIN text file:
      // the direct read proves the gate, not the converter seam.)
      const smallPath = path.join(tempDir, '小.txt')
      await writeFile(smallPath, 'tiny', 'utf8')
      const under = await getProjectFileLineText({ path: smallPath, version: 1, logger: LOGGER })
      expect(under!.lines).toEqual(['tiny'])
    } finally {
      EXTRACT_DOCUMENT_TEXT_LIMITS.maxBytes = realMaxBytes
    }
  })
})

describe('PFL-04 — the (path, version) cache key invalidates on version change', () => {
  it('same path+version reuses the cache (conversion runs ONCE)', async () => {
    const filePath = path.join(tempDir, '教材.docx')
    await writeFile(filePath, 'BINARY-ISH', 'utf8')
    let conversions = 0
    setProjectContextLineTextConverterForTests(async () => {
      conversions += 1
      return { text: '术前核查\n术后随访' }
    })
    const first = await getProjectFileLineText({ path: filePath, version: 3, logger: LOGGER })
    const second = await getProjectFileLineText({ path: filePath, version: 3, logger: LOGGER })
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(second).toBe(first)
    expect(conversions).toBe(1)
  })

  it('a NEW version at the same record path re-converts and serves the new body (PFL-04)', async () => {
    const filePath = path.join(tempDir, '教材.docx')
    let conversions = 0
    setProjectContextLineTextConverterForTests(async () => {
      conversions += 1
      return conversions === 1 ? { text: '版本一的行' } : { text: '版本二的行' }
    })
    await writeFile(filePath, 'V1', 'utf8')
    const v1 = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    // The publish of v2 lands at the SAME registered path (atomic rename).
    await writeFile(filePath, 'V2', 'utf8')
    const v2 = await getProjectFileLineText({ path: filePath, version: 2, logger: LOGGER })
    expect(v1!.lines).toEqual(['版本一的行'])
    expect(v2!.lines).toEqual(['版本二的行'])
    expect(conversions).toBe(2)
    // The v1 entry is dead the moment the bytes changed (those bytes are gone)
    // — the module only ever serves the CURRENT bytes; the facade only ever
    // asks for the current version, and it re-converts instead of inventing.
    const currentAgain = await getProjectFileLineText({ path: filePath, version: 2, logger: LOGGER })
    expect(currentAgain!.lines).toEqual(['版本二的行'])
    expect(conversions).toBe(2)
  })

  it('a same-version IN-PLACE edit invalidates via mtime alone (REAL second write, same byte length)', async () => {
    const filePath = path.join(tempDir, '笔记.md')
    await writeFile(filePath, '旧的一行', 'utf8')
    const before = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(before!.lines).toEqual(['旧的一行'])
    // Second call at the same path+version: served from cache — the staleness
    // guard holds WITHOUT any re-read of the body (observable only through
    // the converter seam, which plain text never reaches).
    await writeFile(path.join(tempDir, '其他.docx'), 'X', 'utf8')
    setProjectContextLineTextConverterForTests(async () => {
      throw new Error('must not convert')
    })
    const again = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(again).toBe(before)
    setProjectContextLineTextConverterForTests(null)
    // Red line ⑥: the Agent may edit the local copy in place — same version,
    // same SIZE (both bodies are 4 han = 12 UTF-8 bytes), different bytes. A
    // REAL second write moves mtime on its own; no utimes nudge (review
    // 测试缺口 3): the guard must invalidate on mtime ALONE.
    await writeFile(filePath, '新的一行', 'utf8')
    const after = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(after!.lines).toEqual(['新的一行'])
    expect(after).not.toBe(before)
  })

  it('a rename-over replacement invalidates STRUCTURALLY via the inode guard', async () => {
    const filePath = path.join(tempDir, '替换.txt')
    const incomingPath = path.join(tempDir, 'incoming.txt')
    await writeFile(filePath, 'AAAA', 'utf8')
    await writeFile(incomingPath, 'BBBB', 'utf8')
    // Force the SAME size and the SAME mtime on both — after the rename-over
    // only the inode can tell the replacement apart.
    const stamp = new Date(Date.now() - 60_000)
    await utimes(filePath, stamp, stamp)
    await utimes(incomingPath, stamp, stamp)
    const before = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(before!.lines).toEqual(['AAAA'])
    // Rename-over: same path, same size, same mtime — new inode (review 附加).
    await rename(incomingPath, filePath)
    const after = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(after!.lines).toEqual(['BBBB'])
  })
})

describe('review P1-3 — capacity and in-flight merge', () => {
  it('racing same-key misses merge into ONE load (the converter runs once)', async () => {
    const filePath = path.join(tempDir, '并发.docx')
    await writeFile(filePath, 'X', 'utf8')
    let conversions = 0
    setProjectContextLineTextConverterForTests(async () => {
      conversions += 1
      await new Promise(resolve => setTimeout(resolve, 20))
      return { text: '并发加载的正文' }
    })
    const [a, b] = await Promise.all([
      getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER }),
      getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER }),
    ])
    expect(a).not.toBeNull()
    expect(b).toBe(a)
    expect(conversions).toBe(1)
  })

  it('a FAILED load clears its in-flight entry (never poisons a retry)', async () => {
    const filePath = path.join(tempDir, '毒化.docx')
    await writeFile(filePath, 'X', 'utf8')
    let calls = 0
    setProjectContextLineTextConverterForTests(async () => {
      calls += 1
      await new Promise(resolve => setTimeout(resolve, 20))
      if (calls === 1) throw new Error('transient failure')
      return { text: '恢复后的正文' }
    })
    // Both racing callers merge onto the ONE failing load; both answer null.
    const [a, b] = await Promise.all([
      getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER }),
      getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER }),
    ])
    expect(a).toBeNull()
    expect(b).toBeNull()
    expect(calls).toBe(1)
    // The settled failure is gone from the in-flight map — the retry converts.
    const retry = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(retry!.lines).toEqual(['恢复后的正文'])
    expect(calls).toBe(2)
  })

  it('the 32-entry cap holds a FULL full-library sweep (review P1-3a)', async () => {
    let conversions = 0
    setProjectContextLineTextConverterForTests(async () => {
      conversions += 1
      return { text: `转换${conversions}` }
    })
    const paths = Array.from({ length: 33 }, (_, index) => path.join(tempDir, `书${index}.docx`))
    for (const filePath of paths) await writeFile(filePath, 'X', 'utf8')
    // One full sweep: 20 files/call (the P1-1 bound) — 32 entries hold it all.
    for (const filePath of paths.slice(0, 32)) {
      await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    }
    expect(conversions).toBe(32)
    // A second sweep re-reads every file from cache — the old cap of 8 would
    // have re-converted most of the tail here.
    for (const filePath of paths.slice(0, 32)) {
      await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    }
    expect(conversions).toBe(32)
    // The 33rd insert evicts the FIRST file's entry.
    await getProjectFileLineText({ path: paths[32] as string, version: 1, logger: LOGGER })
    expect(conversions).toBe(33)
    await getProjectFileLineText({ path: paths[0] as string, version: 1, logger: LOGGER })
    expect(conversions).toBe(34)
    // The most recent entries are still cached.
    await getProjectFileLineText({ path: paths[32] as string, version: 1, logger: LOGGER })
    expect(conversions).toBe(34)
  })
})

describe('the REAL shared-runner path (测试缺口 2 — no runner changes)', () => {
  it('a binary file enqueues through the SHARED document-text queue; plain text does not', async () => {
    // A slow task sits FIRST in the process-wide queue. If the binary
    // conversion goes through the shared runner (as line-text is contracted
    // to), it cannot even START until the slow task is done — so its answer
    // cannot settle before slowDone flipped. A direct (non-queued) conversion
    // would resolve in about a millisecond, long before.
    let slowDone = false
    const slow = enqueueDocumentTextConversion(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
      slowDone = true
    })
    const docxPath = path.join(tempDir, '书.docx')
    await writeFile(docxPath, 'BINARY', 'utf8')
    setProjectContextLineTextConverterForTests(null)
    const binaryView = getProjectFileLineText({ path: docxPath, version: 1, logger: LOGGER })
    const later = enqueueDocumentTextConversion(async () => {})
    // Under bun test the worker chunk is missing → the conversion fails
    // honestly to null; the assertion is about WHERE it ran.
    expect(await binaryView).toBeNull()
    expect(slowDone).toBe(true)
    await slow
    await later

    // The plain-text twin: the direct read does NOT queue — it settles while
    // the slow task is still running.
    let slowDone2 = false
    const slow2 = enqueueDocumentTextConversion(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
      slowDone2 = true
    })
    const txtPath = path.join(tempDir, '笔记.txt')
    await writeFile(txtPath, '直接读', 'utf8')
    const view = await getProjectFileLineText({ path: txtPath, version: 1, logger: LOGGER })
    expect(view!.lines).toEqual(['直接读'])
    expect(slowDone2).toBe(false)
    await slow2
  })
})

describe('failure faces', () => {
  it('an empty converted body answers null (nothing to line-number)', async () => {
    const filePath = path.join(tempDir, 'empty.docx')
    await writeFile(filePath, 'X', 'utf8')
    setProjectContextLineTextConverterForTests(async () => ({ text: '' }))
    const text = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(text).toBeNull()
  })

  it('a throwing converter answers null and caches nothing', async () => {
    const filePath = path.join(tempDir, 'broken.docx')
    await writeFile(filePath, 'X', 'utf8')
    let calls = 0
    setProjectContextLineTextConverterForTests(async () => {
      calls += 1
      throw new Error('converter exploded')
    })
    const first = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    const second = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(first).toBeNull()
    expect(second).toBeNull()
    expect(calls).toBe(2)
  })

  it('a missing file answers null', async () => {
    const text = await getProjectFileLineText({
      path: path.join(tempDir, 'gone.txt'),
      version: 1,
      logger: LOGGER,
    })
    expect(text).toBeNull()
  })
})
