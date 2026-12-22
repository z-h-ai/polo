/**
 * POO-400 U7 — model-guidance contract across the five surfaces the model
 * actually reads: the bundled host doc, the system prompt, the session
 * tool-defs `browser_tool` description, the browser-tools tool description
 * and the runtime `--help` text.
 *
 * Contract (Spec rule 13 / plan problem 11):
 * - every surface documents `act` and the external confirmation card;
 * - no surface carries the "evaluate document.title" example (it always
 *   failed on external pages; the string-mode example shows quote handling
 *   with `evaluate location.href + ";" + document.title` instead);
 * - the doc and the system prompt list the commands that show a confirmation
 *   card on external pages and condition screenshot advice on image support.
 */

import { describe, expect, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// The prompt builder gates the browser section on the storage toggle and reads
// preferences — stub both exactly like system-compact-prompt.test.ts so the
// test is deterministic on any machine.
mock.module('../../config/generative-ui.ts', () => ({
  GenerativeUiCapabilitySchema: {
    safeParse: (value: unknown) => ({ success: true as const, data: value }),
    parse: (value: unknown) => value,
  },
  setGenerativeUiRemoteCapability: () => {},
  isGenerativeUiRemoteInlineDisabled: () => false,
  isGenerativeUiRemoteCanvasDisabled: () => false,
  isGenerativeUiInlineEnabled: () => true,
  isGenerativeUiCanvasEnabled: () => true,
}))
const actualStorage = await import('../../config/storage.ts')
mock.module('../../config/storage.ts', () => ({
  ...actualStorage,
  getBrowserToolEnabled: () => true,
}))
mock.module('../../config/preferences.ts', () => ({
  getCoAuthorPreference: () => false,
  formatPreferencesForPrompt: () => '',
}))

import { getSystemPrompt } from '../../prompts/system'
import { BROWSER_TOOL_DESCRIPTION } from '../browser-tools.ts'
import { getBrowserToolHelp } from '../browser-tool-runtime.ts'
import { TOOL_DESCRIPTIONS } from '@polo-ai/session-tools-core'

const doc = readFileSync(join(import.meta.dir, '../../../../../apps/electron/resources/docs/browser-tools.md'), 'utf8')

function buildPrompt(): string {
  return getSystemPrompt(
    undefined,
    undefined,
    '/tmp/workspace',
    '/tmp/workspace',
    undefined,
    'Polo AI Backend',
    false,
  )
}

describe('POO-400 model guidance contract (five surfaces)', () => {
  const sys = buildPrompt()
  const defs = TOOL_DESCRIPTIONS.browser_tool ?? ''
  const help = getBrowserToolHelp()

  test('every surface documents act without the banned evaluate example', () => {
    for (const [name, text] of [['doc', doc], ['system prompt', sys], ['tool-defs', defs], ['tool description', BROWSER_TOOL_DESCRIPTION], ['help', help]] as const) {
      expect(text.length, name).toBeGreaterThan(0)
      expect(text, name).not.toContain('evaluate document.title')
    }
    expect(doc).toContain('act <sub-step>')
    expect(sys).toContain('act <sub-step>')
    expect(defs).toContain('`act 收起产品面板`')
    expect(BROWSER_TOOL_DESCRIPTION).toContain('`act 打开项目详情`')
    expect(help).toContain('act <sub-step>')
  })

  test('every surface but the help command reference mentions the confirmation card', () => {
    for (const [name, text] of [['doc', doc], ['system prompt', sys], ['tool-defs', defs], ['tool description', BROWSER_TOOL_DESCRIPTION]] as const) {
      expect(text, name).toContain('confirmation card')
    }
    // the help act line documents when the user is asked
    expect(help).toContain('otherwise asks the user or returns guidance')
  })

  test('doc and system prompt list the external confirmation rules and act conditions', () => {
    // POO-477: the doc now documents the nine-item blacklist for FULL ACCESS —
    // only the nine items ask on a real website, everything else executes
    // cardless (user-facing wording: the internal ticket numbers are gone from
    // the model-facing doc). POO-478: reading long content now has its
    // read-only `read` command, so the "forthcoming" placeholder is gone —
    // every surface points reading at `read` and keeps scripts as the
    // fallback. The system prompt keeps the confirmation-card command list and
    // states the drag rule per mode (not blacklisted: full access does not
    // ask, ask/plan does).
    expect(doc).toContain('nine-item blacklist')
    expect(doc).toContain('ask EVERY time')
    expect(doc).toContain('ONCE PER SITE')
    expect(doc).toContain('read @e12')
    expect(doc).toContain('never asks')
    expect(doc).toContain('prefer it over `evaluate`')
    expect(doc).not.toContain('forthcoming')
    expect(doc).not.toContain('POO-')
    expect(sys).toContain('evaluate')
    expect(sys).toContain('browser_tool read [@eN]')
    expect(sys).toContain('Dragging is not on the blacklist')
    for (const [name, text] of [['doc', doc], ['system prompt', sys]] as const) {
      expect(text, name).toContain('no dangerous word')
      expect(text, name).toContain('BOTH fast models agree')
    }
    // The read-only read command reaches every command-reference surface
    // (POO-478): the session tool-defs, the tool description and the runtime
    // help — so a model on any of them learns to prefer `read` over scripts.
    expect(defs).toContain('`read @e12`')
    expect(BROWSER_TOOL_DESCRIPTION).toContain('`read @e12`')
    expect(help).toContain('read [@eN]')
  })

  test('screenshot advice is conditioned on image support', () => {
    for (const [name, text] of [['doc', doc], ['system prompt', sys], ['help', help]] as const) {
      expect(text, name).toContain('view images')
    }
  })

  test('the string-mode evaluate example keeps its quote lesson without scanning hits', () => {
    // tool-defs never carried a string-mode example — only the example list
    for (const [name, text] of [['tool description', BROWSER_TOOL_DESCRIPTION], ['help', help]] as const) {
      expect(text, name).toContain('evaluate location.href + ";" + document.title')
    }
    expect(doc).toContain('evaluate location.href')
    expect(defs).toContain('`evaluate location.href`')
  })
})
