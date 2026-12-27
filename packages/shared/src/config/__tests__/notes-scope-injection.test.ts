import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { resolveNotesScopeKey } from '../preferences.ts'
import { createProductSpaceContextKey, type AccountId, type ProductSpaceId } from '../../product-spaces/index.ts'

// POO-516 V15: the space-notes injection rides formatPreferencesForPrompt's
// optional notesScopeKey. THE INVARIANT (易错六处 #5): a call WITHOUT the
// key is byte-identical to the pre-POO-516 output — even when the
// preferences file already carries notesByContext data. Pinned here by
// byte-comparing two config dirs: one WITH the data but no key passed, one
// WITHOUT the data at all.

const PREFERENCES_MODULE_PATH = pathToFileURL(
  join(import.meta.dir, '..', 'preferences.ts'),
).href

function runFormatEval(configDir: string, code: string): string {
  const run = Bun.spawnSync(
    [process.execPath, '--eval',
      `import { formatPreferencesForPrompt } from '${PREFERENCES_MODULE_PATH}'; ${code}`],
    {
      env: { ...process.env, POLO_AI_CONFIG_DIR: configDir },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  if (run.exitCode !== 0) {
    throw new Error(run.stderr.toString())
  }
  return run.stdout.toString().trim()
}

const ACCOUNT = 'account-inject' as AccountId
const SPACE = 'space-inject' as ProductSpaceId

function configDirWith(prefs: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'polo-notes-inject-'))
  writeFileSync(join(dir, 'preferences.json'), JSON.stringify(prefs), 'utf-8')
  return dir
}

describe('notesScopeKey injection (POO-516 V15)', () => {
  it('WITHOUT the key the output is byte-identical with or without notesByContext data (易错六处 #5)', () => {
    const contextKey = createProductSpaceContextKey(ACCOUNT, SPACE)
    const withData = configDirWith({
      timezone: 'Asia/Shanghai',
      notesByContext: {
        [contextKey]: [
          { id: 'fp-1', text: '在做数据看板', source: 'insight', updatedAt: 20 },
          { id: 'fp-2', text: '对接 ERP', source: 'user', updatedAt: 10 },
        ],
      },
    })
    const withoutData = configDirWith({ timezone: 'Asia/Shanghai' })

    const outputWithData = runFormatEval(withData, 'console.log(JSON.stringify(formatPreferencesForPrompt()))')
    const outputWithoutData = runFormatEval(withoutData, 'console.log(JSON.stringify(formatPreferencesForPrompt()))')

    expect(outputWithData).toEqual(outputWithoutData)
    expect(outputWithData).not.toContain('在做数据看板')
    expect(JSON.parse(outputWithData)).not.toContain('Notes about this space')
  })

  it('WITH the key the current space\u2019s entries ride the prompt (newest first)', () => {
    const contextKey = createProductSpaceContextKey(ACCOUNT, SPACE)
    const otherKey = createProductSpaceContextKey(ACCOUNT, 'space-other' as ProductSpaceId)
    const dir = configDirWith({
      timezone: 'Asia/Shanghai',
      notesByContext: {
        [contextKey]: [
          { id: 'fp-2', text: '对接 ERP', source: 'user', updatedAt: 10 },
          { id: 'fp-1', text: '在做数据看板', source: 'insight', updatedAt: 20 },
        ],
        [otherKey]: [{ id: 'fp-9', text: '别的空间的条目绝不能出现', source: 'insight', updatedAt: 30 }],
      },
    })

    const out = JSON.parse(runFormatEval(
      dir,
      `console.log(JSON.stringify(formatPreferencesForPrompt({ notesScopeKey: ${JSON.stringify(contextKey)} })))`,
    )) as string

    expect(out).toContain('### Notes about this space')
    expect(out).toContain('- 在做数据看板')
    expect(out).toContain('- 对接 ERP')
    expect(out).not.toContain('别的空间的条目绝不能出现')
    // Newest first (updatedAt 20 before 10).
    expect(out.indexOf('在做数据看板')).toBeLessThan(out.indexOf('对接 ERP'))
  })

  it('an empty notes list with the key stays byte-identical to no key', () => {
    const contextKey = createProductSpaceContextKey(ACCOUNT, SPACE)
    const withEmpty = configDirWith({ timezone: 'Asia/Shanghai', notesByContext: { [contextKey]: [] } })
    const bare = configDirWith({ timezone: 'Asia/Shanghai' })

    const outEmpty = runFormatEval(withEmpty, `console.log(JSON.stringify(formatPreferencesForPrompt({ notesScopeKey: ${JSON.stringify(contextKey)} })))`)
    const outBare = runFormatEval(bare, 'console.log(JSON.stringify(formatPreferencesForPrompt()))')

    expect(outEmpty).toEqual(outBare)
  })

  it('resolveNotesScopeKey: requires BOTH ids; returns the versioned context key', () => {
    expect(resolveNotesScopeKey(undefined)).toBeUndefined()
    expect(resolveNotesScopeKey(null)).toBeUndefined()
    expect(resolveNotesScopeKey({ accountId: 'a' })).toBeUndefined()
    expect(resolveNotesScopeKey({ productSpaceId: 's' })).toBeUndefined()
    expect(resolveNotesScopeKey({ accountId: 'a', productSpaceId: 's' }))
      .toBe(createProductSpaceContextKey('a' as AccountId, 's' as ProductSpaceId))
  })

  it('the file\u2019s own injection text still parses with the section (sanity on quoting)', () => {
    // The section join must be real newlines (not literal \n backslashes).
    const contextKey = createProductSpaceContextKey(ACCOUNT, SPACE)
    const dir = configDirWith({
      notesByContext: { [contextKey]: [{ id: 'fp-1', text: '多行\n文本', source: 'user', updatedAt: 1 }] },
    })
    const raw = readFileSync(join(dir, 'preferences.json'), 'utf-8')
    expect(raw).toContain('多行\\n文本')

    const out = runFormatEval(
      dir,
      `console.log(JSON.stringify(formatPreferencesForPrompt({ notesScopeKey: ${JSON.stringify(contextKey)} })))`,
    )
    expect(JSON.parse(out)).toContain('- 多行\n文本')
  })
})
