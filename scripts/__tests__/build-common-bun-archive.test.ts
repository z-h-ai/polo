import { afterEach, describe, expect, it } from 'bun:test'
import { execSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractBunArchive } from '../build/common'

const roots: string[] = []

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
  roots.length = 0
})

function makeFixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'bun-archive-extract-'))
  roots.push(root)
  return root
}

/** Create a real zip with a nested entry, the same shape as a Bun release archive. */
function makeBunLikeZip(root: string): string {
  const staging = join(root, 'staging')
  mkdirSync(join(staging, 'bun-dummy-x64'), { recursive: true })
  writeFileSync(join(staging, 'bun-dummy-x64', 'bun'), '#!/bin/sh\necho dummy bun\n')

  const zipPath = join(root, 'bun-dummy-x64.zip')
  execSync(`zip -r -q ${JSON.stringify(zipPath)} bun-dummy-x64`, { cwd: staging })
  return zipPath
}

/** Slice a top-level function body out of the source, without hardcoding line numbers. */
function functionBody(source: string, signature: string): string {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line.includes(signature))
  expect(start).toBeGreaterThanOrEqual(0)
  const end = lines.findIndex((line, i) => i > start && line.startsWith('}'))
  expect(end).toBeGreaterThan(start)
  return lines.slice(start, end + 1).join('\n')
}

// Skipped on win32 hosts: fixtures are built with `zip` and extracted with the host's `unzip`, which Windows runner images no longer provide.
describe('extractBunArchive', () => {
  it.skipIf(process.platform === 'win32')('extracts a real zip on darwin', async () => {
    const root = makeFixtureRoot()
    const zipPath = makeBunLikeZip(root)
    const destDir = join(root, 'dest-darwin')
    mkdirSync(destDir, { recursive: true })

    await extractBunArchive(zipPath, destDir, 'darwin')

    const extracted = join(destDir, 'bun-dummy-x64', 'bun')
    expect(existsSync(extracted)).toBe(true)
    expect(readFileSync(extracted, 'utf8')).toBe('#!/bin/sh\necho dummy bun\n')
  })

  it.skipIf(process.platform === 'win32')('extracts a real zip on linux', async () => {
    const root = makeFixtureRoot()
    const zipPath = makeBunLikeZip(root)
    const destDir = join(root, 'dest-linux')
    mkdirSync(destDir, { recursive: true })

    await extractBunArchive(zipPath, destDir, 'linux')

    const extracted = join(destDir, 'bun-dummy-x64', 'bun')
    expect(existsSync(extracted)).toBe(true)
    expect(readFileSync(extracted, 'utf8')).toBe('#!/bin/sh\necho dummy bun\n')
  })
})

describe('extractBunArchive source contract (win32 branch, not executable on this host)', () => {
  const source = readFileSync(join(import.meta.dir, '..', 'build', 'common.ts'), 'utf8')
  const extractBody = functionBody(source, 'export async function extractBunArchive')
  const downloadBunBody = functionBody(source, 'export async function downloadBun')
  const downloadUvBody = functionBody(source, 'export async function downloadUv')
  // POO-486 U2: the lark-cli zip shares the same win32 extraction command.
  const downloadLarkCliBody = functionBody(source, 'export async function downloadLarkCli')

  it('uses Expand-Archive -LiteralPath in the win32 branch', () => {
    const win32Branch = extractBody.slice(0, extractBody.indexOf('return;'))
    expect(win32Branch).toContain("platform === 'win32'")
    expect(win32Branch).toContain('Expand-Archive -LiteralPath')
    expect(win32Branch).toContain('powershell -NoProfile -ExecutionPolicy Bypass')
  })

  it('keeps unzip -o only after the win32 branch returns', () => {
    const beforeReturn = extractBody.slice(0, extractBody.indexOf('return;'))
    const afterReturn = extractBody.slice(extractBody.indexOf('return;'))
    expect(beforeReturn).not.toContain('unzip -o')
    expect(afterReturn).toContain('unzip -o')
  })

  it('pins the full PowerShell command, the same one downloadUv()/downloadLarkCli()/downloadDwsCli() use (exactly 4 occurrences)', () => {
    const powershellPrefix = 'powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath \''
    // POO-486 U2: the third occurrence is downloadLarkCli()'s — same command.
    // POO-486 U3: the fourth occurrence is downloadDwsCli()'s — same command.
    expect(source.split(powershellPrefix).length - 1).toBe(4)

    // Variable placeholders stay literal so the exact command strings are pinned.
    const bunCommand =
      'powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath \'${zipPath}\' -DestinationPath \'${destDir}\' -Force"'
    const uvCommand =
      'powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath \'${assetPath}\' -DestinationPath \'${extractDir}\' -Force"'
    const larkCliCommand =
      'powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath \'${assetPath}\' -DestinationPath \'${extractDir}\' -Force"'
    const dwsCliCommand =
      'powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath \'${assetPath}\' -DestinationPath \'${platformExtractDir}\' -Force"'
    expect(extractBody).toContain(bunCommand)
    expect(downloadUvBody).toContain(uvCommand)
    expect(downloadLarkCliBody).toContain(larkCliCommand)

    const downloadDwsCliBody = functionBody(source, 'export async function downloadDwsCli')
    expect(downloadDwsCliBody).toContain(dwsCliCommand)

    // Same flag set, in the same order, at all call sites.
    const normalize = (command: string) => command.replace(/\$\{[^}]+\}/g, '<path>')
    expect(normalize(bunCommand)).toBe(normalize(uvCommand))
    expect(normalize(uvCommand)).toBe(normalize(larkCliCommand))
    expect(normalize(larkCliCommand)).toBe(normalize(dwsCliCommand))
  })

  it('downloadBun calls extractBunArchive and no longer shells out to unzip directly', () => {
    expect(downloadBunBody).toContain('extractBunArchive(')
    expect(downloadBunBody).not.toContain('`unzip')
    expect(downloadBunBody).not.toContain('unzip -o')
  })
})
