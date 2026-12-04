import { describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { strToU8, zipSync } from 'fflate'
import {
  CreatorSkillArchiveError,
  decodeZipEntryName,
  extractAndValidateProjectSkillArchive,
  preflightCreatorSkillArchive,
  scanCreatorSkillDirectory,
  validateCreatorSkillArchive,
  validateProjectSkillFiles,
} from '../archive'
import { CreatorSkillMetadataError, parseCreatorSkillMetadata } from '../metadata'
import { DEFAULT_SKILL_ARCHIVE_POLICY } from '../types'

const VALID_SKILL = `---
name: review-helper
description: Reviews changes against a checklist.
icon: "🧭"
requiredSources:
  - github
alwaysAllow:
  - read
---

Review the selected change carefully.
`

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CRC32_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value
  for (let bit = 0; bit < 8; bit += 1) {
    crc = (crc & 1) === 1
      ? 0xedb88320 ^ (crc >>> 1)
      : crc >>> 1
  }
  return crc >>> 0
})

function crc32(parts: Buffer[]): number {
  let crc = 0xffffffff
  for (const part of parts) {
    for (const byte of part) {
      crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(typeName: string, data: Buffer): Buffer {
  const type = Buffer.from(typeName, 'ascii')
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length, 0)
  type.copy(chunk, 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32([type, data]), 8 + data.length)
  return chunk
}

function validPng(width = 1, height = 1, includeEnd = true): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const scanlines = Buffer.alloc(height * (1 + width * 4))
  for (let row = 0; row < height; row += 1) {
    scanlines[row * (1 + width * 4)] = 0
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scanlines)),
    ...(includeEnd ? [pngChunk('IEND', Buffer.alloc(0))] : []),
  ])
}

async function writeZip(
  root: string,
  entries: Record<string, Uint8Array | string>,
  name = 'skill.zip',
): Promise<string> {
  const path = join(root, name)
  const bytes = zipSync(Object.fromEntries(
    Object.entries(entries).map(([entryPath, value]) => [
      entryPath,
      typeof value === 'string' ? strToU8(value) : value,
    ]),
  ))
  await writeFile(path, bytes)
  return path
}

async function withTemp(
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'creator-skill-archive-test-'))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function browserIssue(entries: Parameters<typeof parseCreatorSkillMetadata>[0]) {
  try {
    parseCreatorSkillMetadata(entries)
    throw new Error('expected browser metadata parsing to fail')
  } catch (error) {
    expect(error).toBeInstanceOf(CreatorSkillMetadataError)
    return (error as CreatorSkillMetadataError).issues[0]!
  }
}

async function archiveRootIssue(archivePath: string): Promise<CreatorSkillArchiveError['issues'][number]> {
  try {
    await validateCreatorSkillArchive({ archivePath, slug: 'review-helper' })
    throw new Error('expected archive validation to fail')
  } catch (error) {
    expect(error).toBeInstanceOf(CreatorSkillArchiveError)
    expect((error as CreatorSkillArchiveError).code).toBe('invalid_skill_archive')
    return (error as CreatorSkillArchiveError).issues[0]!
  }
}

async function archiveIssue(archivePath: string): Promise<CreatorSkillArchiveError['issues'][number]> {
  try {
    await validateCreatorSkillArchive({ archivePath, slug: 'review-helper' })
    throw new Error('expected archive validation to fail')
  } catch (error) {
    expect(error).toBeInstanceOf(CreatorSkillArchiveError)
    expect((error as CreatorSkillArchiveError).code).toBe('skill_validation_failed')
    return (error as CreatorSkillArchiveError).issues[0]!
  }
}

describe('Creator Skill archive validation', () => {
  it('validates, normalizes, hashes, and safely extracts a package', async () => {
    await withTemp(async root => {
      const archivePath = await writeZip(root, {
        'review-helper/': '',
        'review-helper/SKILL.md': VALID_SKILL,
        'review-helper/references/checklist.txt': 'Check authorization.\n',
        '__MACOSX/._SKILL.md': 'packaging noise',
        'review-helper/.DS_Store': 'packaging noise',
      })
      const destinationRoot = join(root, 'stage')
      const validated = await validateCreatorSkillArchive({
        archivePath,
        slug: 'review-helper',
        destinationRoot,
      })

      expect(validated.metadata).toEqual({
        name: 'review-helper',
        description: 'Reviews changes against a checklist.',
        icon: '🧭',
        requiredSources: ['github'],
        alwaysAllow: ['read'],
      })
      expect(validated.manifest.map(entry => entry.path)).toEqual([
        'SKILL.md',
        'references/checklist.txt',
      ])
      expect(validated.warnings).toHaveLength(2)
      expect(validated.warnings.every(issue => issue.severity === 'warning')).toBe(true)

      const installed = join(destinationRoot, 'review-helper')
      const rescanned = await scanCreatorSkillDirectory(installed)
      expect(rescanned.contentDigest).toBe(validated.contentDigest)
      expect(await readFile(join(installed, 'SKILL.md'), 'utf8')).toBe(VALID_SKILL)
      expect((await stat(join(installed, 'SKILL.md'))).mode & 0o111).toBe(0)
    })
  })

  it('shares root and icon failures with browser metadata validation', async () => {
    await withTemp(async root => {
      const multipleRoots = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL,
        'other/file.txt': 'outside',
      }, 'roots.zip')
      expect(await archiveRootIssue(multipleRoots)).toMatchObject({
        code: 'invalid_skill_root',
        path: '',
        message: 'ZIP must contain exactly one root directory matching the Creator Skill slug',
      })

      const remoteIcon = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL.replace(
          'icon: "🧭"',
          'icon: "https://example.test/icon.png"',
        ),
      }, 'remote-icon.zip')
      await expect(validateCreatorSkillArchive({
        archivePath: remoteIcon,
        slug: 'review-helper',
      })).rejects.toMatchObject({
        code: 'skill_validation_failed',
        issues: [{
          code: 'invalid_skill_content',
          path: 'review-helper/SKILL.md',
          field: 'icon',
          message: 'Creator Skill frontmatter icon must be an emoji, not a URL, file path, or decorative text',
        }],
      })

      const decoratedText = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL.replace(
          'icon: "🧭"',
          'icon: "Review 🧭"',
        ),
      }, 'text-icon.zip')
      await expect(validateCreatorSkillArchive({
        archivePath: decoratedText,
        slug: 'review-helper',
      })).rejects.toMatchObject({
        code: 'skill_validation_failed',
        issues: [{ code: 'invalid_skill_content', field: 'icon' }],
      })

      const pathIcon = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL.replace(
          'icon: "🧭"',
          'icon: "./icon.png"',
        ),
      }, 'path-icon.zip')
      await expect(validateCreatorSkillArchive({
        archivePath: pathIcon,
        slug: 'review-helper',
      })).rejects.toMatchObject({
        code: 'skill_validation_failed',
        issues: [{ code: 'invalid_skill_content', field: 'icon' }],
      })
    })
  })

  it('matches browser root issues for empty, noise-only, wrong-root, and multiple-root ZIPs', async () => {
    await withTemp(async root => {
      const cases = [
        ['empty', {}, []],
        ['noise-only', { '__MACOSX/._SKILL.md': 'noise' }, [{ path: '__MACOSX/._SKILL.md', content: 'noise' }]],
        ['wrong-root', { 'other/SKILL.md': VALID_SKILL }, [{ path: 'other/SKILL.md', content: VALID_SKILL }]],
        [
          'multiple-root',
          { 'review-helper/SKILL.md': VALID_SKILL, 'other/README.md': 'second root' },
          [
            { path: 'review-helper/SKILL.md', content: VALID_SKILL },
            { path: 'other/README.md', content: 'second root' },
          ],
        ],
      ] as const
      for (const [name, entries, browserEntries] of cases) {
        const archivePath = await writeZip(root, entries, `${name}.zip`)
        let expected: CreatorSkillMetadataError
        try {
          parseCreatorSkillMetadata(browserEntries, 'review-helper')
          throw new Error('expected browser metadata parsing to fail')
        } catch (error) {
          expect(error).toBeInstanceOf(CreatorSkillMetadataError)
          expected = error as CreatorSkillMetadataError
        }
        expect(await archiveRootIssue(archivePath)).toMatchObject(expected.issues[0]!)
      }
    })
  })

  it('accepts an explicit root-directory record and rejects ordinary root files', async () => {
    await withTemp(async root => {
      const explicitRoot = await writeZip(root, {
        'review-helper/': '',
        'review-helper/SKILL.md': VALID_SKILL,
      }, 'explicit-root.zip')
      await expect(validateCreatorSkillArchive({
        archivePath: explicitRoot,
        slug: 'review-helper',
      })).resolves.toMatchObject({ metadata: { name: 'review-helper' } })

      const rootFile = await writeZip(root, {
        'README.md': 'ordinary root file',
        'review-helper/SKILL.md': VALID_SKILL,
      }, 'root-file.zip')
      expect(await archiveRootIssue(rootFile)).toMatchObject({
        code: 'invalid_skill_root',
        path: '',
        message: 'ZIP must contain exactly one root directory matching the Creator Skill slug',
      })
    })
  })

  it('keeps client preflight structural and leaves content validation to the server', async () => {
    await withTemp(async root => {
      const archivePath = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL.replace(
          'icon: "🧭"',
          'icon: "https://example.test/icon.png"',
        ),
        'review-helper/.DS_Store': 'noise',
      })
      const result = await preflightCreatorSkillArchive({
        archivePath,
        slug: 'review-helper',
      })
      expect(result.archiveChecksum).toMatch(/^[a-f0-9]{64}$/)
      expect(result.warnings).toMatchObject([
        { code: 'packaging_noise_removed', severity: 'warning' },
      ])
    })
  })

  it('rejects executable payloads and identity mismatches', async () => {
    await withTemp(async root => {
      const executable = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL,
        'review-helper/references/tool': new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0]),
      })
      await expect(validateCreatorSkillArchive({
        archivePath: executable,
        slug: 'review-helper',
      })).rejects.toMatchObject({
        code: 'invalid_skill_archive',
        issues: [{ code: 'executable_binary' }],
      })

      const validArchive = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL,
      }, 'checksum.zip')
      await expect(validateCreatorSkillArchive({
        archivePath: validArchive,
        slug: 'review-helper',
        expectedArchiveChecksum: '0'.repeat(64),
      })).rejects.toBeInstanceOf(CreatorSkillArchiveError)
      await expect(validateCreatorSkillArchive({
        archivePath: validArchive,
        slug: 'review-helper',
        expectedArchiveChecksum: '0'.repeat(64),
      })).rejects.toMatchObject({ code: 'checksum_mismatch' })
    })
  })

  it('allows arbitrary business directories while retaining every archive safety check', async () => {
    await withTemp(async root => {
      const archivePath = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL,
        'review-helper/agents/reviewer.md': 'Review changes.',
        'review-helper/scripts/check.sh': '#!/bin/sh\necho safe script text\n',
        'review-helper/assets/prompt.txt': 'asset',
        'review-helper/templates/report.md': '# Report',
        'review-helper/custom-ai-data/example.json': '{"ok":true}',
      }, 'business-directories.zip')
      const validated = await validateCreatorSkillArchive({ archivePath, slug: 'review-helper' })
      expect(validated.metadata.name).toBe('review-helper')
      expect(validated.manifest.map(entry => entry.path)).toEqual([
        'SKILL.md',
        'agents/reviewer.md',
        'assets/prompt.txt',
        'custom-ai-data/example.json',
        'scripts/check.sh',
        'templates/report.md',
      ])
    })
  })

  it('rejects invalid Creator metadata names and root-name mismatches', async () => {
    await withTemp(async root => {
      for (const [name, content] of [
        ['invalid-name', VALID_SKILL.replace('name: review-helper', 'name: Polo Test')],
        ['leading-name-space', VALID_SKILL.replace('name: review-helper', 'name: " review-helper"')],
        ['trailing-name-space', VALID_SKILL.replace('name: review-helper', 'name: "review-helper "')],
        ['root-mismatch', VALID_SKILL.replace('name: review-helper', 'name: another-skill')],
      ] as const) {
        const archivePath = await writeZip(root, { 'review-helper/SKILL.md': content }, `${name}.zip`)
        try {
          await validateCreatorSkillArchive({ archivePath, slug: 'review-helper' })
          throw new Error('expected invalid Creator metadata to fail')
        } catch (error) {
          expect(error).toBeInstanceOf(CreatorSkillArchiveError)
          const archiveError = error as CreatorSkillArchiveError
          expect(archiveError.code).toBe('skill_validation_failed')
          expect(archiveError.issues).toContainEqual(expect.objectContaining({
            code: 'invalid_skill_content',
            field: 'name',
          }))
        }
      }
    })
  })

  it('uses the shared per-entry metadata length limits', async () => {
    await withTemp(async root => {
      for (const [field, maxLength] of [
        ['globs', 2_048],
        ['alwaysAllow', 512],
        ['requiredSources', 512],
      ] as const) {
        const archivePath = await writeZip(root, {
          'review-helper/SKILL.md': `---
name: review-helper
description: Reviews changes against a checklist.
${field}: [${JSON.stringify('x'.repeat(maxLength + 1))}]
---

Review the selected change carefully.
`,
        }, `${field}-too-long.zip`)
        expect(await archiveIssue(archivePath)).toEqual(expect.objectContaining({
          code: 'invalid_skill_content',
          path: 'review-helper/SKILL.md',
          field,
          message: `Creator Skill ${field} entries must be at most ${maxLength} characters`,
        }))
      }
    })
  })

  it('counts description length by Unicode code point through archive validation', async () => {
    await withTemp(async root => {
      const accepted = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL.replace(
          'description: Reviews changes against a checklist.',
          `description: ${JSON.stringify('😀'.repeat(8_192))}`,
        ),
      }, 'description-at-limit.zip')
      await expect(validateCreatorSkillArchive({
        archivePath: accepted,
        slug: 'review-helper',
      })).resolves.toMatchObject({ metadata: { description: '😀'.repeat(8_192) } })

      const rejected = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL.replace(
          'description: Reviews changes against a checklist.',
          `description: ${JSON.stringify('😀'.repeat(8_193))}`,
        ),
      }, 'description-over-limit.zip')
      expect(await archiveIssue(rejected)).toEqual(expect.objectContaining({
        code: 'invalid_skill_content',
        path: 'review-helper/SKILL.md',
        field: 'description',
        message: 'Creator Skill description must be at most 8192 characters',
      }))
    })
  })

  it("uses the browser parser's strict UTF-8 error and packaging-noise policy", async () => {
    await withTemp(async root => {
      const noisyArchive = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL,
        '__MACOSX/._SKILL.md': 'noise',
        'review-helper/.DS_Store': 'noise',
        'review-helper/Thumbs.db': 'noise',
        'review-helper/desktop.ini': 'noise',
        'review-helper/._resource': 'noise',
      }, 'noise.zip')
      const noisyResult = await validateCreatorSkillArchive({
        archivePath: noisyArchive,
        slug: 'review-helper',
      })
      expect(noisyResult.manifest.map(entry => entry.path)).toEqual(['SKILL.md'])
      expect(noisyResult.warnings.map(warning => warning.code)).toEqual([
        'packaging_noise_removed',
        'packaging_noise_removed',
        'packaging_noise_removed',
        'packaging_noise_removed',
        'packaging_noise_removed',
      ])

      const invalidUtf8Archive = await writeZip(root, {
        'review-helper/SKILL.md': new Uint8Array([0xff, 0xfe]),
      }, 'invalid-utf8.zip')
      await expect(validateCreatorSkillArchive({
        archivePath: invalidUtf8Archive,
        slug: 'review-helper',
      })).rejects.toMatchObject({
        code: 'skill_validation_failed',
        issues: [{
          code: 'invalid_skill_utf8',
          path: 'review-helper/SKILL.md',
          message: 'SKILL.md must contain valid UTF-8 text',
        }],
      })
    })
  })

  it('fully validates icon PNG structure, CRC, termination, and dimensions', async () => {
    await withTemp(async root => {
      const validIconArchive = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL,
        'review-helper/icon.png': validPng(),
      }, 'valid-icon.zip')
      expect((await validateCreatorSkillArchive({
        archivePath: validIconArchive,
        slug: 'review-helper',
      })).manifest.map(item => item.path)).toContain('icon.png')

      const badCrc = Buffer.from(validPng())
      badCrc[29] = badCrc[29]! ^ 0xff
      const truncatedChunk = Buffer.concat([
        PNG_SIGNATURE,
        Buffer.from([0, 0, 0, 13]),
        Buffer.from('IHDR'),
        Buffer.alloc(4),
      ])
      const invalidIcons: Array<[string, Buffer]> = [
        ['signature-only', Buffer.concat([PNG_SIGNATURE, Buffer.from('garbage')])],
        ['truncated-chunk', truncatedChunk],
        ['missing-iend', validPng(1, 1, false)],
        ['bad-crc', badCrc],
        ['oversized-dimensions', validPng(4_097, 1)],
      ]

      for (const [name, icon] of invalidIcons) {
        const archivePath = await writeZip(root, {
          'review-helper/SKILL.md': VALID_SKILL,
          'review-helper/icon.png': icon,
        }, `${name}.zip`)
        await expect(validateCreatorSkillArchive({
          archivePath,
          slug: 'review-helper',
        })).rejects.toMatchObject({
          code: 'invalid_skill_archive',
          issues: [{
            code: 'invalid_icon_format',
            path: 'review-helper/icon.png',
          }],
        })
      }
    })
  })

  it('rejects file and directory type conflicts before extraction', async () => {
    await withTemp(async root => {
      const archivePath = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL,
        'review-helper/references': 'not a directory',
        'review-helper/references/nested.txt': 'cannot exist below a file',
      })
      await expect(validateCreatorSkillArchive({
        archivePath,
        slug: 'review-helper',
        destinationRoot: join(root, 'stage'),
      })).rejects.toMatchObject({
        code: 'invalid_skill_archive',
        issues: [{ code: 'path_type_conflict', path: 'review-helper/references/nested.txt' }],
      })

      const ordinaryReferencesFile = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL,
        'review-helper/references': 'ordinary business content is allowed',
      }, 'references-file.zip')
      await expect(preflightCreatorSkillArchive({
        archivePath: ordinaryReferencesFile,
        slug: 'review-helper',
      })).resolves.toBeDefined()
    })
  })

  it('shares canonical SKILL.md failures with browser metadata parsing', async () => {
    await withTemp(async root => {
      for (const [name, entries] of [
        ['missing', {
          'review-helper/README.md': 'missing entrypoint',
        }],
        ['nested', {
          'review-helper/references/SKILL.md': 'not another entrypoint',
        }],
        ['case-variant', {
          'review-helper/skill.MD': VALID_SKILL,
        }],
        ['multiple', {
          'review-helper/SKILL.md': VALID_SKILL,
          'review-helper/references/SKILL.md': 'not another entrypoint',
        }],
      ] as const) {
        const archivePath = await writeZip(root, entries, `${name}.zip`)
        const metadataEntries = Object.entries(entries).map(([path, content]) => ({ path, content }))
        const expected = browserIssue(metadataEntries)
        expect(await archiveIssue(archivePath)).toMatchObject({
          code: expected.code,
          path: expected.path,
          message: expected.message,
        })
      }
    })
  })

  it('shares the empty SKILL.md body failure with browser and content validation', async () => {
    await withTemp(async root => {
      const emptySkill = `---
name: review-helper
description: Reviews changes against a checklist.
---
`
      const expected = browserIssue([{ path: 'review-helper/SKILL.md', content: emptySkill }])
      const archivePath = await writeZip(root, { 'review-helper/SKILL.md': emptySkill }, 'empty-body.zip')
      expect(await archiveIssue(archivePath)).toMatchObject({
        code: expected.code,
        path: expected.path,
        field: expected.field,
        message: expected.message,
        suggestion: expected.suggestion,
      })
    })
  })

  it('rejects path traversal during preflight without writing outside staging', async () => {
    await withTemp(async root => {
      const archivePath = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL,
        'review-helper/references/../../escaped.txt': 'escaped',
      })
      await expect(preflightCreatorSkillArchive({
        archivePath,
        slug: 'review-helper',
      })).rejects.toMatchObject({
        code: 'invalid_skill_archive',
        issues: [{ code: 'path_traversal' }],
      })
      expect(await readFile(join(root, 'escaped.txt'), 'utf8').catch(() => null)).toBeNull()
    })
  })

  it('rejects an oversized central directory made only of empty directories', async () => {
    await withTemp(async root => {
      const directories = Object.fromEntries(
        Array.from({ length: 1_001 }, (_, index) => [
          `review-helper/references/empty-${index}/`,
          new Uint8Array(),
        ]),
      )
      const archivePath = await writeZip(root, directories, 'empty-directories.zip')

      await expect(preflightCreatorSkillArchive({
        archivePath,
        slug: 'review-helper',
      })).rejects.toMatchObject({
        code: 'archive_policy_exceeded',
        issues: [{ code: 'max_entry_count_exceeded' }],
      })
    })
  })

  it('excludes packaging noise from configured file-count and expanded-size limits', async () => {
    await withTemp(async root => {
      const skillBytes = Buffer.byteLength(VALID_SKILL)
      const noiseEntries = Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [
          `__MACOSX/noise-${index}/.DS_Store`,
          new Uint8Array(),
        ]),
      )
      const manyNoiseArchive = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL,
        ...noiseEntries,
      }, 'many-noise-files.zip')
      const manyNoise = await validateCreatorSkillArchive({
        archivePath: manyNoiseArchive,
        slug: 'review-helper',
        policy: {
          ...DEFAULT_SKILL_ARCHIVE_POLICY,
          maxFileCount: 1,
        },
      })
      expect(manyNoise.manifest.map(item => item.path)).toEqual(['SKILL.md'])
      expect(manyNoise.warnings).toHaveLength(200)

      const largeNoiseArchive = await writeZip(root, {
        'review-helper/SKILL.md': VALID_SKILL,
        '__MACOSX/large/.DS_Store': Buffer.alloc(skillBytes * 10),
      }, 'large-noise-file.zip')
      const largeNoise = await validateCreatorSkillArchive({
        archivePath: largeNoiseArchive,
        slug: 'review-helper',
        policy: {
          ...DEFAULT_SKILL_ARCHIVE_POLICY,
          maxFileCount: 1,
          maxFileBytes: skillBytes,
          maxExpandedBytes: skillBytes,
        },
      })
      expect(largeNoise.manifest.map(item => item.path)).toEqual(['SKILL.md'])
      expect(largeNoise.warnings).toMatchObject([{
        code: 'packaging_noise_removed',
        severity: 'warning',
      }])
    })
  })
})

/* ── POO-268: ZIP entry names that carry UTF-8 WITHOUT the bit-11 flag ───── */

/** Minimal STORE-only ZIP writer with explicit control of the UTF-8 flag
 * (bit 11). fflate always sets the flag for non-ASCII names, but archives
 * written by other tools (the POO-268 user package: 77 entries, 0 flagged,
 * 52 CJK names) store UTF-8 bytes without it. */
function buildRawZip(entries: Record<string, Uint8Array | string>, utf8Flag: boolean): Buffer {
  const crcOf = (data: Buffer) => {
    let crc = 0xffffffff
    for (const byte of data) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
    return (crc ^ 0xffffffff) >>> 0
  }
  const flag = utf8Flag ? 0x800 : 0
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, value] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8')
    const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value)
    const crc = crcOf(data)
    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flag, 6)
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x5821, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    nameBytes.copy(local, 30)
    const central = Buffer.alloc(46 + nameBytes.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flag, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x5821, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBytes.copy(central, 46)
    locals.push(local, data)
    centrals.push(central)
    offset += local.length + data.length
  }
  const centralDir = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(centrals.length, 8)
  eocd.writeUInt16LE(centrals.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralDir, eocd])
}

describe('POO-268: ZIP entry name decoding', () => {
  it('flagged UTF-8 names decode as UTF-8', () => {
    const raw = Buffer.from('huahuo-events/参考资料/话术.md', 'utf8')
    expect(decodeZipEntryName(raw, true)).toBe('huahuo-events/参考资料/话术.md')
  })

  it('unflagged UTF-8 names decode as UTF-8 instead of CP437 mojibake', () => {
    const raw = Buffer.from('huahuo-events/参考资料/话术.md', 'utf8')
    expect(decodeZipEntryName(raw, false)).toBe('huahuo-events/参考资料/话术.md')
    // What yauzl's own decoder produced for the same bytes.
    expect(decodeZipEntryName(raw, false)).not.toContain('Φ')
  })

  it('unflagged legacy 8-bit names fall back to the CP437 mapping yauzl uses', () => {
    // 0x82 / 0x82 -> "é" in both decoders; 0x80..0xFF alone is never valid UTF-8.
    expect(decodeZipEntryName(Buffer.from([0x82, 0x82, 0x2e, 0x74, 0x78, 0x74]), false)).toBe('éé.txt')
    expect(decodeZipEntryName(Buffer.from([0xb0]), false)).toBe('░')
  })

  it('ASCII-only names are identical under every rule', () => {
    const raw = Buffer.from('SKILL.md', 'ascii')
    expect(decodeZipEntryName(raw, false)).toBe('SKILL.md')
    expect(decodeZipEntryName(raw, true)).toBe('SKILL.md')
  })

  it('extractAndValidateProjectSkillArchive keeps unflagged UTF-8 paths intact', async () => {
    const zip = buildRawZip({
      'huahuo-events/SKILL.md': VALID_SKILL,
      'huahuo-events/references/话术.md': '# 话术\n',
      'huahuo-events/references/types/活动卡.md': '# 活动卡\n',
    }, false)
    const result = await extractAndValidateProjectSkillArchive({ archiveBytes: new Uint8Array(zip) })
    expect(result.inferredSlug).toBe('huahuo-events')
    expect(result.files.map(file => file.path).sort()).toEqual([
      'SKILL.md',
      'references/types/活动卡.md',
      'references/话术.md',
    ])
  })

  it('carries measured actual/limit values on the size and count gates', async () => {
    const tooBig = Buffer.alloc(20 * 1024 * 1024 + 1, 0x41)
    const zip = buildRawZip({
      'big-skill/SKILL.md': VALID_SKILL,
      'big-skill/assets/blob.bin': tooBig,
    }, true)
    try {
      await extractAndValidateProjectSkillArchive({ archiveBytes: new Uint8Array(zip) })
      throw new Error('expected the oversized file to be rejected')
    } catch (error) {
      expect(error).toBeInstanceOf(CreatorSkillArchiveError)
      const archiveError = error as CreatorSkillArchiveError
      expect(archiveError.code).toBe('archive_policy_exceeded')
      expect(archiveError.issues[0]).toMatchObject({
        code: 'max_file_bytes_exceeded',
        path: 'big-skill/assets/blob.bin',
        actual: tooBig.length,
        limit: 20 * 1024 * 1024,
      })
    }
  })

  it('POO-268 relaxed spec: allows Skill.md case variants, Office PK docs, arbitrary icon.png, scripts/fonts/JSON, and >2MiB files under default 50/20/100MiB limits', async () => {
    // Office .docx starts with PK\x03\x04 — must NOT be rejected as a nested archive.
    const fakeDocx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('docx-template-payload')])
    // Non-PNG bytes named icon.png must NOT be rejected.
    const nonStrictIcon = Buffer.from('<svg></svg>', 'utf8')
    // A 3 MiB font file (previously rejected under 2 MiB) now passes under 20 MiB default.
    const bigFont = Buffer.alloc(3 * 1024 * 1024, 0x42)
    const zip = buildRawZip({
      'my-skill/Skill.md': '# My Relaxed Skill\n\nPlain markdown without YAML frontmatter.\n',
      'my-skill/templates/report.docx': fakeDocx,
      'my-skill/icon.png': nonStrictIcon,
      'my-skill/fonts/NotoSansSC.ttf': bigFont,
      'my-skill/scripts/run.py': 'print("hello")\n',
      'my-skill/config/schema.json': '{"ok":true}\n',
    }, true)

    const result = await extractAndValidateProjectSkillArchive({ archiveBytes: new Uint8Array(zip) })
    expect(result.inferredSlug).toBe('my-skill')
    expect(result.files.map(f => f.path).sort()).toEqual([
      'SKILL.md',
      'config/schema.json',
      'fonts/NotoSansSC.ttf',
      'icon.png',
      'scripts/run.py',
      'templates/report.docx',
    ])
    expect(result.skillMdContent).toContain('My Relaxed Skill')
  })

  it('POO-268 relaxed spec: still rejects nested .zip/.7z/.rar, ELF binaries, and non-UTF-8 SKILL.md', async () => {
    expect(() => validateProjectSkillFiles([
      { path: 'SKILL.md', bytes: Buffer.from('# Skill') },
      { path: 'bundle.7z', bytes: Buffer.from('archive') },
    ])).toThrow(CreatorSkillArchiveError)

    expect(() => validateProjectSkillFiles([
      { path: 'SKILL.md', bytes: Buffer.from('# Skill') },
      { path: 'bin/tool', bytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]) },
    ])).toThrow(CreatorSkillArchiveError)

    expect(() => validateProjectSkillFiles([
      { path: 'SKILL.md', bytes: Buffer.from([0xff, 0xfe, 0x80, 0x81]) },
    ])).toThrow(CreatorSkillArchiveError)
  })

  it('POO-268 configurable limits: honors raised policy.maxFiles beyond 200', async () => {
    const entries: Record<string, string | Buffer> = { 'many-files/SKILL.md': '# Many files\n' }
    for (let i = 0; i < 250; i += 1) {
      entries[`many-files/data/f-${i}.json`] = '{}'
    }
    const zip = buildRawZip(entries, true)
    const result = await extractAndValidateProjectSkillArchive({
      archiveBytes: new Uint8Array(zip),
      policy: { maxFiles: 300 },
    })
    expect(result.files.length).toBe(251)
  })
})
