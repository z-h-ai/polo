import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { SESSION_TOOL_NAMES, SESSION_TOOL_REGISTRY } from '@polo-ai/session-tools-core'

import {
  CAPABILITY_BY_ID,
  CAPABILITY_IDS,
  CAPABILITY_MANIFEST,
  CLI_CAPABILITY_IDS,
  EXPOSED_CAPABILITIES,
  SESSION_TOOL_TO_CAPABILITY,
} from '../manifest'

/**
 * POO-667 C0 — the capability manifest contract (AC-C0-1 / AC-C0-9 seed).
 *
 * The load-time zod validation + uniqueness/highRiskClass invariants run at
 * import (a bad manifest fails the whole file); here the CONTENT pins:
 * - exactly 17 exposed (13 tool-bound + 4 library), the plan's first batch;
 * - every tool-bound capability ↔ SESSION_TOOL_REGISTRY bidirectionally
 *   (tool exists, def.capabilityId === id);
 * - the 4 library entries carry sessionTool:null and their names never
 *   appear in the session tool table;
 * - placeholders stay honest (non-exposed rows declare no exits/executor);
 * - the 34 i18n keys for exposed capabilities + 16 error keys exist in ALL
 *   SEVEN locales, alphabetical (the CI script re-checks; this pins the
 *   repo-local truth without the script).
 */

const LOCALES = ['de', 'en', 'es', 'hu', 'ja', 'pl', 'zh-Hans'] as const

function loadLocale(code: (typeof LOCALES)[number]): Record<string, string> {
  // __tests__ → capabilities → src → packages/shared/src/i18n/locales
  const path = join(import.meta.dir, '..', '..', '..', 'src', 'i18n', 'locales', `${code}.json`)
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>
}

describe('POO-667 capability manifest (AC-C0-1)', () => {
  it('registers exactly 17 exposed capabilities', () => {
    expect(CAPABILITY_MANIFEST.length).toBe(30)
    expect(EXPOSED_CAPABILITIES).toHaveLength(17)
    expect(new Set(CAPABILITY_IDS).size).toBe(CAPABILITY_IDS.length)
  })

  it('binds 13 session tools bidirectionally with the registry', () => {
    const toolBound = EXPOSED_CAPABILITIES.filter((entry) => entry.exits.sessionTool)
    expect(toolBound).toHaveLength(13)
    for (const entry of toolBound) {
      const tool = entry.exits.sessionTool as string
      expect(SESSION_TOOL_NAMES.has(tool), `tool ${tool} of ${entry.id} must be registered`).toBe(true)
      expect(SESSION_TOOL_REGISTRY.get(tool)?.capabilityId).toBe(entry.id)
    }
    // Reverse direction: every capabilityId in the registry resolves.
    const registryCapabilityIds = [...SESSION_TOOL_REGISTRY.values()]
      .map((def) => def.capabilityId)
      .filter((id): id is string => typeof id === 'string')
    expect(registryCapabilityIds).toHaveLength(13)
    for (const id of registryCapabilityIds) {
      expect(CAPABILITY_BY_ID.get(id)?.status).toBe('exposed')
      expect(SESSION_TOOL_TO_CAPABILITY.get(CAPABILITY_BY_ID.get(id)!.exits.sessionTool as string)).toBe(id)
    }
  })

  it('keeps the 4 library entries out of the session tool table', () => {
    const library = EXPOSED_CAPABILITIES.filter((entry) => entry.domain === 'library')
    expect(library.map((entry) => entry.id).sort()).toEqual(['library.list', 'library.read', 'library.search', 'library.upload'])
    for (const entry of library) {
      expect(entry.exits.sessionTool).toBeNull()
      expect(entry.exits.cli).toBe(true)
      expect(entry.executor).toBe('server-core')
      expect(SESSION_TOOL_NAMES.has(entry.id)).toBe(false)
    }
  })

  it('keeps connector.feishu.* on the electron-main executor and the high-risk pair confirmed', () => {
    const feishu = EXPOSED_CAPABILITIES.filter((entry) => entry.domain === 'connector')
    expect(feishu.map((entry) => entry.id).sort()).toEqual([
      'connector.feishu.connect',
      'connector.feishu.disconnect',
      'connector.feishu.status',
    ])
    for (const entry of feishu) expect(entry.executor).toBe('electron-main')
    const connect = CAPABILITY_BY_ID.get('connector.feishu.connect')!
    expect(connect.risk).toBe('high')
    expect(connect.highRiskClass).toBe('credential_grant')
    expect(connect.wait?.probe).toBe('connector.feishu.status')
    expect(connect.wait?.done).toEqual(['connected'])
    expect(CAPABILITY_BY_ID.get('connector.feishu.disconnect')!.highRiskClass).toBe('credential_revoke')
  })

  it('keeps placeholders honest (no fake exits/executor)', () => {
    for (const entry of CAPABILITY_MANIFEST) {
      if (entry.status === 'exposed') continue
      expect(entry.blockedReason, `${entry.id} must explain why`).toBeTruthy()
      expect(entry.exits.sessionTool).toBeNull()
      expect(entry.exits.cli).toBe(false)
      expect(entry.executor).toBeNull()
    }
    // The plan's named gaps stay listed (cap list --all 如实输出).
    for (const id of ['project.delete', 'project.open', 'library.delete', 'connector.feishu.configure', 'extAccess.setTier']) {
      expect(CAPABILITY_BY_ID.has(id), `${id} placeholder missing`).toBe(true)
    }
    // 缺口域 8 行.
    const gapRows = CAPABILITY_MANIFEST.filter(
      (entry) => entry.status === 'not_exposed' && !['project.delete', 'library.delete', 'connector.feishu.configure', 'extAccess.setTier'].includes(entry.id),
    )
    expect(gapRows).toHaveLength(8)
  })

  it('exposes every first-batch capability through the CLI exit', () => {
    expect(CLI_CAPABILITY_IDS.size).toBe(17)
    expect(CLI_CAPABILITY_IDS.has('library.upload')).toBe(true)
    expect(CLI_CAPABILITY_IDS.has('project.delete')).toBe(false)
  })
})

describe('POO-667 structured capability summaries (review P2-7)', () => {
  it('every entry returns {summaryKey,params} whose key is capability.<id>.summary.* in all 7 locales', () => {
    for (const entry of CAPABILITY_MANIFEST) {
      const produced = entry.summarizeArgs({})
      expect(produced.summaryKey.startsWith(`capability.${entry.id}.summary.`), entry.id).toBe(true)
      expect(produced.summaryKey.startsWith(`${entry.titleKey.slice(0, -'title'.length)}summary.`), entry.id).toBe(true)
      for (const locale of LOCALES) {
        expect(typeof loadLocale(locale)[produced.summaryKey], `${locale} ${produced.summaryKey}`).toBe('string')
      }
      for (const value of Object.values(produced.params ?? {})) {
        expect(['string', 'number'], `${entry.id} params`).toContain(typeof value)
      }
    }
    // The one multi-variant summary: project.list flips leaf keys on includeArchived.
    const archived = CAPABILITY_BY_ID.get('project.list')!.summarizeArgs({ includeArchived: true })
    expect(archived.summaryKey).toBe('capability.project.list.summary.withArchived')
    for (const locale of LOCALES) {
      expect(typeof loadLocale(locale)[archived.summaryKey], `${locale} ${archived.summaryKey}`).toBe('string')
    }
  })

  it('member summaries carry the target member count and role (review P3: audit answers "who/what role")', () => {
    const add = CAPABILITY_BY_ID.get('project.memberAdd')!.summarizeArgs({ projectId: 'p1', accountIds: ['a', 'b'], role: 'manager' })
    expect(add.summaryKey).toBe('capability.project.memberAdd.summary.default')
    expect(add.params).toEqual({ members: 2, role: 'manager', projectId: 'p1' })
    const update = CAPABILITY_BY_ID.get('project.memberUpdateRole')!.summarizeArgs({ projectId: 'p1', targetAccountId: 'a', role: 'member' })
    expect(update.params).toEqual({ members: 1, role: 'member', projectId: 'p1' })
    const remove = CAPABILITY_BY_ID.get('project.memberRemove')!.summarizeArgs({ projectId: 'p1', targetAccountId: 'a' })
    expect(remove.params).toEqual({ members: 1, projectId: 'p1' })
  })

  it('library.upload keeps only the basename when name is absent (review P3: no full local path in audit)', () => {
    const upload = CAPABILITY_BY_ID.get('library.upload')!
    expect(upload.summarizeArgs({ projectId: 'p', filePath: '/Users/wow/notes/report final.png' }).params).toEqual({ name: 'report final.png' })
    expect(upload.summarizeArgs({ projectId: 'p', filePath: 'C:\\Users\\wow\\a.png' }).params).toEqual({ name: 'a.png' })
    expect(upload.summarizeArgs({ projectId: 'p', filePath: '/x/ignored.png', name: 'given.png' }).params).toEqual({ name: 'given.png' })
    expect(upload.summarizeArgs({ projectId: 'p' }).params).toEqual({ name: '' })
  })
})

describe('POO-667 capability i18n keys (AC-C0-9 seed)', () => {
  it('has title+summary for all 17 exposed capabilities and 16 error keys, in all 7 locales', () => {
    const exposedIds = EXPOSED_CAPABILITIES.map((entry) => entry.id)
    expect(exposedIds).toHaveLength(17)
    for (const locale of LOCALES) {
      const messages = loadLocale(locale)
      for (const id of exposedIds) {
        expect(typeof messages[`capability.${id}.title`], `${locale} capability.${id}.title`).toBe('string')
        expect(typeof messages[`capability.${id}.summary`], `${locale} capability.${id}.summary`).toBe('string')
      }
      for (const code of [
        'EXT_ACCESS_PAIR_REQUIRED',
        'EXT_ACCESS_DISABLED',
        'EXT_ACCESS_PAIR_EXPIRED',
        'EXT_ACCESS_PAIR_REVOKED',
        'EXT_ACCESS_PAIR_PENDING',
        'EXT_ACCESS_CAPABILITY_UNKNOWN',
        'EXT_ACCESS_CAPABILITY_UNAVAILABLE',
        'EXT_ACCESS_SCOPE_REQUIRED',
        'EXT_ACCESS_WORKSPACE_REQUIRED',
        'EXT_ACCESS_RENDERER_REQUIRED',
        'EXT_ACCESS_CHANNEL_NOT_ALLOWED',
        'EXT_ACCESS_CONFIRM_DENIED',
        'EXT_ACCESS_CONFIRM_TIMEOUT',
        'EXT_ACCESS_CONFIRM_UNAVAILABLE',
        'EXT_ACCESS_RATE_LIMITED',
        'EXT_ACCESS_CONFLICT',
      ]) {
        const key = `externalAccess.error.${code.replace(/^EXT_ACCESS_/, '').replace(/_/g, '-').toLowerCase()}`
        expect(typeof messages[key], `${locale} ${key}`).toBe('string')
      }
    }
  })
})
