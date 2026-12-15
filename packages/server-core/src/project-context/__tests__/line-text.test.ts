import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  getProjectFileLineText,
  resetProjectContextLineTextCacheForTests,
  setProjectContextLineTextConverterForTests,
} from '../line-text'

/**
 * POO-376 — the line tools' plain-text cache (project-context/line-text.ts).
 *
 * Covered here: the (record path, version) keying (PFL-04 — a version change
 * re-converts, a same-version hit does not), the same-version mtime+size
 * staleness guard (an in-place edit invalidates too), line splitting (CRLF,
 * trailing newline), plain-text direct read, empty/unreadable bodies answering
 * null, and the small LRU cap.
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

  it('a same-version IN-PLACE edit invalidates via the mtime+size guard', async () => {
    const filePath = path.join(tempDir, '笔记.md')
    await writeFile(filePath, '旧的一行', 'utf8')
    const before = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(before!.lines).toEqual(['旧的一行'])
    // Second call at the same path+version: served from cache — the mtime+
    // size guard holds WITHOUT any re-read of the body (observable only
    // through the converter seam, which plain text never reaches).
    await writeFile(path.join(tempDir, '其他.docx'), 'X', 'utf8')
    setProjectContextLineTextConverterForTests(async () => {
      throw new Error('must not convert')
    })
    const again = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(again).toBe(before)
    setProjectContextLineTextConverterForTests(null)
    // Red line ⑥: the Agent may edit the local copy in place — same version,
    // but the view must go stale and serve the NEW bytes.
    await writeFile(filePath, '新的一行，更长', 'utf8')
    // Ensure an mtime difference even on coarse clocks.
    const later = new Date(Date.now() + 5000)
    await utimes(filePath, later, later)
    const after = await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    expect(after!.lines).toEqual(['新的一行，更长'])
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

describe('LRU cap', () => {
  it('evicts the oldest entry beyond eight files', async () => {
    let conversions = 0
    setProjectContextLineTextConverterForTests(async () => {
      conversions += 1
      return { text: `转换${conversions}` }
    })
    const paths = Array.from({ length: 9 }, (_, index) => path.join(tempDir, `书${index}.docx`))
    for (const filePath of paths) await writeFile(filePath, 'X', 'utf8')
    for (const filePath of paths.slice(0, 8)) {
      await getProjectFileLineText({ path: filePath, version: 1, logger: LOGGER })
    }
    expect(conversions).toBe(8)
    // The ninth insert evicts the FIRST file's entry — re-reading it converts.
    await getProjectFileLineText({ path: paths[8] as string, version: 1, logger: LOGGER })
    expect(conversions).toBe(9)
    await getProjectFileLineText({ path: paths[0] as string, version: 1, logger: LOGGER })
    expect(conversions).toBe(10)
    // The most recent entries are still cached.
    await getProjectFileLineText({ path: paths[8] as string, version: 1, logger: LOGGER })
    expect(conversions).toBe(10)
  })
})
