import { describe, it, expect, mock, beforeEach } from 'bun:test'

// Stub the preferences module so we can toggle `getCoAuthorPreference` per test
// without touching disk. `formatPreferencesForPrompt` is stubbed to '' because
// it's unrelated to the behavior under test here.
let mockIncludeCoAuthoredBy = true
mock.module('../../config/preferences.ts', () => ({
  getCoAuthorPreference: () => mockIncludeCoAuthoredBy,
  formatPreferencesForPrompt: () => '',
}))

import { getSystemPrompt } from '../system'
import { PERMISSION_MODE_CONFIG } from '../../agent/mode-types'

const GIT_CONVENTIONS_HEADING = '## Git Conventions'
const CO_AUTHOR_TRAILER = 'Co-Authored-By: Polo AI <agents-noreply@polo.ai>'

describe('system prompt guidance', () => {
  it('uses backend-neutral debug log querying guidance (rg/grep via Bash)', () => {
    const prompt = getSystemPrompt(
      undefined,
      { enabled: true, logFilePath: '/tmp/main.log' },
      '/tmp/workspace',
      '/tmp/workspace'
    )

    expect(prompt).toContain('Use Bash with `rg`/`grep` to search logs efficiently:')
    expect(prompt).toContain('rg -n "session" "/tmp/main.log"')
    expect(prompt).not.toContain('Use the Grep tool (if available)')
    expect(prompt).not.toContain('Grep pattern=')
  })

  it('does not mention Grep in call_llm tool-dependency guidance', () => {
    const prompt = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')

    expect(prompt).toContain('The subtask needs file/shell tools (for example, Read or Bash)')
    expect(prompt).not.toContain('The subtask needs tools (Read, Bash, Grep)')
  })
})

describe('POO-365 local file access scope guidance', () => {
  const FINDING_FILES_HEADING = '## Finding files'
  const ASK_MODE_NAME = PERMISSION_MODE_CONFIG['ask'].displayName
  const PERSONAL_FOLDERS_SENTENCE =
    `Polo asks before the first access to the user's Desktop, Documents or Downloads folder only in **${ASK_MODE_NAME}** mode; in an attended session the other modes read them without asking. In every mode, Polo blocks searches of the whole home directory or of another app's storage.`

  /** POO-412: default and compact presets share the same section wording. */
  function assertFindingFilesGuidance(prompt: string) {
    expect(prompt).toContain(FINDING_FILES_HEADING)
    // The confirm card is ask-mode-only for interactive sessions; the other
    // modes read directly, and unattended sessions are refused with guidance.
    expect(prompt).toContain('in interactive sessions')
    expect(prompt).toContain(`only in **${ASK_MODE_NAME}** mode`)
    expect(prompt).toContain('Treat these folders as read-only')
    expect(prompt).toContain(PERSONAL_FOLDERS_SENTENCE)
    // The allow-all row promises a prompt-free experience again (POO-412).
    expect(prompt).toContain('Full autonomous execution. No prompts.')
    // The ask row names the personal-folder confirmation.
    expect(prompt).toContain('which the user confirms')
    // The old "every mode asks" wording is gone.
    expect(prompt).not.toContain('Polo asks the user before the first access to each of these folders')
    expect(prompt).not.toContain('In every mode, Polo asks before the first access')
    expect(prompt).not.toContain('Asks only before the first access')
  }

  it('default prompt carries the Finding files section with the ask-mode-only card wording', () => {
    const prompt = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')

    assertFindingFilesGuidance(prompt)
  })

  it('mini preset stays free of the Finding files section', () => {
    const mini = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace', 'mini')

    expect(mini).not.toContain(FINDING_FILES_HEADING)
    expect(mini).not.toContain('Treat these folders as read-only')
    expect(mini).not.toContain(PERSONAL_FOLDERS_SENTENCE)
  })

  it('compact variant carries the same Finding files section', () => {
    const compact = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace',
      undefined,
      undefined,
      undefined,
      { compact: true }
    )

    assertFindingFilesGuidance(compact)
  })
})

describe('POO-367 save-to-project-files routing guidance', () => {
  const SAVING_HEADING = '### Saving plans and files into the project library'
  const UPLOAD_TOOL = 'upload_project_files'
  const NO_RECONFIRM_SENTENCE =
    'Files this session just generated can be uploaded directly — no extra confirmation is needed.'
  const LOCAL_FALLBACK_SENTENCE =
    'If the user only says "save to a file" / "存一下" WITHOUT any project/team/knowledge-base wording, keep the file in the session\'s local folder and mention in the reply that it can be uploaded to the project files.'

  function defaultPrompt(): string {
    return getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
  }

  it('default prompt routes 保存到项目文件 to upload_project_files with the no-reconfirm and local-fallback rules', () => {
    const prompt = defaultPrompt()

    expect(prompt).toContain(SAVING_HEADING)
    expect(prompt).toContain('the project files, team files, or the project knowledge base')
    expect(prompt).toContain(UPLOAD_TOOL)
    expect(prompt).toContain(NO_RECONFIRM_SENTENCE)
    expect(prompt).toContain('Uploads record the session as their provenance source automatically')
    expect(prompt).toContain(LOCAL_FALLBACK_SENTENCE)
    // The Finding files section carries the same routing pointer.
    expect(prompt).toContain('saving a plan or file with explicit project/team wording')
  })

  it('compact variant carries the same saving guidance (shared section, byte-identical rule)', () => {
    const compact = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace',
      undefined,
      undefined,
      undefined,
      { compact: true }
    )

    expect(compact).toContain(SAVING_HEADING)
    expect(compact).toContain(UPLOAD_TOOL)
    expect(compact).toContain(NO_RECONFIRM_SENTENCE)
    expect(compact).toContain(LOCAL_FALLBACK_SENTENCE)
  })

  it('mini preset stays free of the saving guidance', () => {
    const mini = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace', 'mini')

    expect(mini).not.toContain(SAVING_HEADING)
    expect(mini).not.toContain(UPLOAD_TOOL)
  })
})

describe('includeCoAuthoredBy handling', () => {
  beforeEach(() => {
    mockIncludeCoAuthoredBy = true
  })

  it('includes the Git Conventions block when the arg is explicitly true', () => {
    const prompt = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace',
      undefined,
      undefined,
      true
    )

    expect(prompt).toContain(GIT_CONVENTIONS_HEADING)
    expect(prompt).toContain(CO_AUTHOR_TRAILER)
  })

  it('omits the Git Conventions block when the arg is explicitly false', () => {
    const prompt = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace',
      undefined,
      undefined,
      false
    )

    expect(prompt).not.toContain(GIT_CONVENTIONS_HEADING)
    expect(prompt).not.toContain(CO_AUTHOR_TRAILER)
  })

  // Regression test for #576: Pi-backed sessions called getSystemPrompt without
  // the 7th arg, and the function silently defaulted to `true`, ignoring the
  // user's preference. The defensive fallback in getSystemPrompt should now
  // resolve to getCoAuthorPreference() when the arg is omitted.
  it('falls back to getCoAuthorPreference() when the arg is omitted (#576)', () => {
    mockIncludeCoAuthoredBy = false

    const prompt = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace',
      undefined,
      'Polo AI Backend'
      // 7th arg omitted — must not regress to `true` default
    )

    expect(prompt).not.toContain(GIT_CONVENTIONS_HEADING)
    expect(prompt).not.toContain(CO_AUTHOR_TRAILER)
  })

  it('falls back to getCoAuthorPreference() === true when the arg is omitted and the user has not opted out', () => {
    mockIncludeCoAuthoredBy = true

    const prompt = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace'
    )

    expect(prompt).toContain(GIT_CONVENTIONS_HEADING)
    expect(prompt).toContain(CO_AUTHOR_TRAILER)
  })
})
