/**
 * POO-500 PA-LEGACY-01 (D9/Q9-C): legacy workspace automations suspend-at-boot.
 *
 * Boot step = suspendLegacyWorkspaceAutomations(), invoked by
 * SessionManager.setupConfigWatcher right before the workspace
 * AutomationSystem loads the config. Contract:
 * - every matcher ends up enabled:false (the engine's suspended semantics);
 * - everything else in the user's file is preserved byte-for-byte semantics
 *   (other fields, unknown top-level keys, legacy tasks/hooks containers);
 * - idempotent — a second boot run rewrites nothing (mtime unchanged);
 * - no file / malformed JSON → no-op, file untouched;
 * - after suspend, the engine loads a config in which nothing can fire.
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AUTOMATIONS_CONFIG_FILE } from '@polo-ai/shared/automations/constants'
import { suspendLegacyWorkspaceAutomations } from '../legacy-suspend'

describe('suspendLegacyWorkspaceAutomations (PA-LEGACY-01)', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'legacy-suspend-test-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  const configPath = () => join(tempDir, AUTOMATIONS_CONFIG_FILE)

  it('suspends every matcher (enabled:false) and keeps all other fields', () => {
    writeFileSync(configPath(), JSON.stringify({
      version: 2,
      automations: {
        SchedulerTick: [
          { name: 'morning brief', cron: '0 9 * * *', timezone: 'Asia/Shanghai', labels: ['brief'], actions: [{ type: 'prompt', prompt: 'good morning' }] },
          { cron: '30 10 * * 1-5', permissionMode: 'safe', actions: [{ type: 'prompt', prompt: 'standup notes' }] },
        ],
        LabelAdd: [
          { matcher: 'urgent', enabled: true, telegramTopic: 'Ops', actions: [{ type: 'prompt', prompt: 'triage' }] },
        ],
      },
      notes: 'user free-form field the suspend must not touch',
    }, null, 2))

    const result = suspendLegacyWorkspaceAutomations(tempDir)

    expect(result.filePresent).toBe(true)
    expect(result.written).toBe(true)
    expect(result.suspended).toBe(3)
    expect(result.matchers).toBe(3)

    const config = JSON.parse(readFileSync(configPath(), 'utf-8'))
    const allMatchers = [...config.automations.SchedulerTick, ...config.automations.LabelAdd]
    expect(allMatchers.length).toBe(3)
    for (const matcher of allMatchers) {
      expect(matcher.enabled).toBe(false)
    }

    // Everything else survives untouched: names, crons, timezones, labels,
    // permissionMode, telegramTopic, actions, version, unknown top-level keys.
    expect(config.automations.SchedulerTick[0]).toMatchObject({ name: 'morning brief', cron: '0 9 * * *', timezone: 'Asia/Shanghai', labels: ['brief'], enabled: false })
    expect(config.automations.SchedulerTick[1]).toMatchObject({ cron: '30 10 * * 1-5', permissionMode: 'safe', enabled: false })
    expect(config.automations.LabelAdd[0]).toMatchObject({ matcher: 'urgent', telegramTopic: 'Ops', enabled: false })
    expect(config.automations.LabelAdd[0].actions).toEqual([{ type: 'prompt', prompt: 'triage' }])
    expect(config.version).toBe(2)
    expect(config.notes).toBe('user free-form field the suspend must not touch')
  })

  it('is idempotent: a second boot run suspends nothing and does not rewrite the file', () => {
    writeFileSync(configPath(), JSON.stringify({
      automations: {
        SchedulerTick: [{ cron: '0 9 * * *', actions: [{ type: 'prompt', prompt: 'daily' }] }],
      },
    }, null, 2))

    const first = suspendLegacyWorkspaceAutomations(tempDir)
    expect(first.written).toBe(true)

    const afterFirst = readFileSync(configPath(), 'utf-8')
    const mtimeAfterFirst = statSync(configPath()).mtimeMs

    const second = suspendLegacyWorkspaceAutomations(tempDir)
    expect(second.suspended).toBe(0)
    expect(second.written).toBe(false)
    expect(second.matchers).toBe(1)

    expect(readFileSync(configPath(), 'utf-8')).toBe(afterFirst)
    expect(statSync(configPath()).mtimeMs).toBe(mtimeAfterFirst)
  })

  it('already-suspended configs are a clean no-op on the very first run', () => {
    writeFileSync(configPath(), JSON.stringify({
      automations: {
        SessionStatusChange: [{ matcher: 'done', enabled: false, actions: [{ type: 'prompt', prompt: 'x' }] }],
      },
    }, null, 2))

    const result = suspendLegacyWorkspaceAutomations(tempDir)
    expect(result.suspended).toBe(0)
    expect(result.written).toBe(false)
    expect(result.matchers).toBe(1)
  })

  it('suspends matchers under the legacy tasks/hooks containers too', () => {
    writeFileSync(configPath(), JSON.stringify({
      tasks: { LabelAdd: [{ matcher: 'old', actions: [{ type: 'prompt', prompt: 'a' }] }] },
      hooks: { FlagChange: [{ matcher: 'hook', actions: [{ type: 'prompt', prompt: 'b' }] }] },
    }))

    const result = suspendLegacyWorkspaceAutomations(tempDir)
    expect(result.suspended).toBe(2)

    const config = JSON.parse(readFileSync(configPath(), 'utf-8'))
    expect(config.tasks.LabelAdd[0].enabled).toBe(false)
    expect(config.hooks.FlagChange[0].enabled).toBe(false)
  })

  it('no automations.json is a no-op', () => {
    const result = suspendLegacyWorkspaceAutomations(tempDir)
    expect(result).toEqual({ suspended: 0, matchers: 0, filePresent: false, written: false })
    expect(existsSync(configPath())).toBe(false)
  })

  it('malformed JSON is left untouched (fail-soft, never throws)', () => {
    writeFileSync(configPath(), '{ this is not json')
    const result = suspendLegacyWorkspaceAutomations(tempDir)
    expect(result.written).toBe(false)
    expect(result.suspended).toBe(0)
    expect(readFileSync(configPath(), 'utf-8')).toBe('{ this is not json')
  })

  it('after suspend the engine loads a config in which no matcher can fire', async () => {
    writeFileSync(configPath(), JSON.stringify({
      automations: {
        SchedulerTick: [{ cron: '* * * * *', actions: [{ type: 'prompt', prompt: 'would fire every minute' }] }],
        LabelAdd: [{ matcher: '.*', actions: [{ type: 'prompt', prompt: 'matches everything' }] }],
      },
    }))

    suspendLegacyWorkspaceAutomations(tempDir)

    // The engine (AutomationSystem) is constructed AFTER the suspend in
    // SessionManager.setupConfigWatcher — mirror that order here.
    const { AutomationSystem } = await import('@polo-ai/shared/automations')
    const system = new AutomationSystem({
      workspaceRootPath: tempDir,
      workspaceId: 'legacy-suspend-test',
    })

    const config = system.getConfig()
    const allMatchers = [...(config?.automations.SchedulerTick ?? []), ...(config?.automations.LabelAdd ?? [])]
    expect(allMatchers.length).toBe(2)
    for (const matcher of allMatchers) {
      expect(matcher.enabled).toBe(false)
    }

    await system.dispose()
  })
})
