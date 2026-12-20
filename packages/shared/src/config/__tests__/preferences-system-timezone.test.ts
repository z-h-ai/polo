import { describe, expect, it } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// POO-391 U1: when no timezone is stored in preferences.json, the prompt
// gains a line with the computer's current system timezone. The machine's
// timezone is pinned via the TZ env var so the assertions are deterministic.
// Like home-quick-access.test.ts, this runs formatPreferencesForPrompt in a
// short-lived `bun --eval` subprocess with POLO_AI_CONFIG_DIR pointed at a
// throwaway config dir, so the real ~/.polo-ai is never touched.

const PREFERENCES_MODULE_PATH = pathToFileURL(
  join(import.meta.dir, '..', 'preferences.ts'),
).href

const EVAL_TEMPLATE = `import { formatPreferencesForPrompt } from '${PREFERENCES_MODULE_PATH}';`

function runFormatEval(configDir: string, code: string, timeZone?: string): string {
  const run = Bun.spawnSync(
    [process.execPath, '--eval', `${EVAL_TEMPLATE} ${code}`],
    {
      env: { ...process.env, POLO_AI_CONFIG_DIR: configDir, ...(timeZone ? { TZ: timeZone } : {}) },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  if (run.exitCode !== 0) {
    throw new Error(run.stderr.toString())
  }
  return run.stdout.toString().trim()
}

function formatWith(configDir: string, code: string, timeZone?: string): string {
  return JSON.parse(runFormatEval(configDir, code, timeZone)) as string
}

function withPreferencesFile(prefs: Record<string, unknown>): string {
  const configDir = mkdtempSync(join(tmpdir(), 'polo-prefs-system-tz-'))
  writeFileSync(join(configDir, 'preferences.json'), JSON.stringify(prefs), 'utf-8')
  return configDir
}

describe('formatPreferencesForPrompt system-timezone fallback (POO-391)', () => {
  it('adds a system-timezone line when no timezone is stored', () => {
    const configDir = withPreferencesFile({ name: '王工' })
    const out = formatWith(
      configDir,
      'console.log(JSON.stringify(formatPreferencesForPrompt()))',
      'Asia/Tokyo',
    )
    expect(out).toContain('- Timezone: Asia/Tokyo')
  })

  it('keeps the stored timezone and does not duplicate the system one', () => {
    const configDir = withPreferencesFile({ name: '王工', timezone: 'Asia/Seoul' })
    const out = formatWith(
      configDir,
      'console.log(JSON.stringify(formatPreferencesForPrompt()))',
      'Asia/Tokyo',
    )
    expect(out).toContain('- Timezone: Asia/Seoul')
    expect(out.match(/^- Timezone: /gm)?.length).toBe(1)
    expect(out).not.toContain('Asia/Tokyo')
  })

  it('outputs no timezone line when the system timezone is unavailable', () => {
    const configDir = withPreferencesFile({ name: '王工' })
    const out = formatWith(
      configDir,
      `
      const OriginalDateTimeFormat = Intl.DateTimeFormat
      // Production calls Intl.DateTimeFormat() without the new keyword
      // (valid per spec), so the stub is a plain function returning the
      // resolved-options object.
      function NoTimeZoneDateTimeFormat() {
        return {
          resolvedOptions() {
            return { locale: 'en-US', timeZone: undefined }
          },
        }
      }
      Intl.DateTimeFormat = NoTimeZoneDateTimeFormat
      try { console.log(JSON.stringify(formatPreferencesForPrompt())) }
      finally { Intl.DateTimeFormat = OriginalDateTimeFormat }
      `,
      'Asia/Tokyo',
    )
    expect(out).not.toContain('- Timezone:')
  })
})
