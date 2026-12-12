import { beforeEach, expect, it, mock } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Substitute the two Generative UI gates exactly like
// prompts/__tests__/system-generative-ui.test.ts does, so the discovery gate
// can be toggled per test without touching the remote capability cache or the
// disk-backed Settings kill switches. The real two-level intersection is
// covered by config/__tests__/generative-ui.test.ts.
let inlineEnabled = true
let canvasEnabled = true
mock.module('../../config/generative-ui.ts', () => ({
  GenerativeUiCapabilitySchema: {
    safeParse: (value: unknown) => ({ success: true as const, data: value }),
    parse: (value: unknown) => value,
  },
  setGenerativeUiRemoteCapability: () => {},
  isGenerativeUiRemoteInlineDisabled: () => false,
  isGenerativeUiRemoteCanvasDisabled: () => false,
  isGenerativeUiInlineEnabled: () => inlineEnabled,
  isGenerativeUiCanvasEnabled: () => canvasEnabled,
}))

import { TestAgent, createMockBackendConfig, createMockWorkspace } from './test-utils.ts'
import { clearBundledAssetsRoot, getBundledAssetsRoot, setBundledAssetsRoot } from '../../utils/paths.ts'
import { invalidateSkillsCache } from '../../skills/storage.ts'

class Consumer extends TestAgent {
  check(tool: string, input: Record<string, unknown>) { return this.checkCanonicalSkillUse(tool, input) }
}

const ASSETS = fileURLToPath(new URL('../../../../../apps/electron', import.meta.url))
const SKILL_FILE = join(ASSETS, 'resources/builtin-skills/polo-create-app/SKILL.md')

function discoveryEntries(injected: string): Array<{ alias: string; readPath: string; source: string }> {
  const block = injected.match(/<native_skill_discovery>([\s\S]*?)<\/native_skill_discovery>/)?.[1]
  expect(block).toBeDefined()
  const jsonLine = block!.split('\n').find(line => line.startsWith('['))
  expect(jsonLine).toBeDefined()
  return JSON.parse(jsonLine!) as Array<{ alias: string; readPath: string; source: string }>
}

/**
 * Point the bundled assets root at the real shipped builtin-skills directory,
 * run the callback with a fresh workspace root, and restore everything — the
 * toggle flags included — so no case leaks state into the next one.
 */
async function withBundledAssets(run: (workspaceRoot: string) => Promise<void>) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'polo-create-app-discovery-ws-'))
  const saved = getBundledAssetsRoot()
  try {
    setBundledAssetsRoot(ASSETS)
    await run(workspaceRoot)
  } finally {
    canvasEnabled = true
    inlineEnabled = true
    invalidateSkillsCache()
    if (saved === undefined) clearBundledAssetsRoot()
    else setBundledAssetsRoot(saved)
    await rm(workspaceRoot, { recursive: true, force: true })
  }
}

/** Enterprise space: local Skills policy-disabled, so discovery reads loadBundledSkills() directly. */
function enterpriseConfig(workspaceRoot: string) {
  return createMockBackendConfig({
    workspace: createMockWorkspace({ rootPath: workspaceRoot }),
    canonicalSkills: { allowLocalSkills: async () => false, load: async () => [], authorize: async () => {}, finish: async () => {} },
  })
}

beforeEach(() => {
  inlineEnabled = true
  canvasEnabled = true
})

it('the create-app Skill ships bundled, is listed in discovery, and its body is not injected into every turn', async () => {
  const body = await readFile(SKILL_FILE, 'utf-8')
  await withBundledAssets(async workspaceRoot => {
    // Bundled guidance remains available even when enterprise policy disables local Skills.
    const agent = new Consumer(enterpriseConfig(workspaceRoot))
    const turn = agent.chat('帮用户做一个摄氏温度换算器小工具')
    try {
      await turn.next()
      const injected = agent.chatCalls[0]!.message
      const entries = discoveryEntries(injected)
      const createApp = entries.find(entry => entry.alias === 'polo-create-app')
      expect(createApp).toBeDefined()
      expect(createApp!.source).toBe('bundled')
      expect(createApp!.readPath).toBe(SKILL_FILE)
      expect(injected).not.toContain(body)
      expect(injected).not.toContain('## How to choose')
      expect(await agent.check('Read', { file_path: SKILL_FILE })).toBeNull()
    } finally {
      await turn.return(undefined as never)
    }
  })
})

it('with the canvas track off, the create-app Skill is dropped from the bundled discovery block', async () => {
  await withBundledAssets(async workspaceRoot => {
    canvasEnabled = false
    const agent = new Consumer(enterpriseConfig(workspaceRoot))
    const turn = agent.chat('帮用户做一个摄氏温度换算器小工具')
    try {
      await turn.next()
      const injected = agent.chatCalls[0]!.message
      const entries = discoveryEntries(injected)
      expect(entries.find(entry => entry.alias === 'polo-create-app')).toBeUndefined()
      // The filter is targeted: the other bundled Skills stay advertised.
      expect(entries.some(entry => entry.alias === 'polo-upload-app')).toBe(true)
      // The whole concept is off: the slug must not appear anywhere in the
      // context injected for this turn (the system prompt gating is covered
      // by the system-generative-ui tests).
      expect(injected).not.toContain('polo-create-app')
    } finally {
      await turn.return(undefined as never)
    }
  })
})

it('with the canvas track off, the create-app Skill is also dropped from the effective (personal space) discovery source', async () => {
  await withBundledAssets(async workspaceRoot => {
    canvasEnabled = false
    const globalRoot = join(workspaceRoot, 'global-skills')
    await mkdir(globalRoot, { recursive: true })
    // Personal space: discovery reads loadEffectiveBundledSkills(...) — the
    // same filter must apply to that source.
    const agent = new Consumer(createMockBackendConfig({
      workspace: createMockWorkspace({ rootPath: workspaceRoot }),
      localGlobalSkillsRoot: globalRoot,
      canonicalSkills: { allowLocalSkills: async () => true, load: async () => [], authorize: async () => {}, finish: async () => {} },
    }))
    const turn = agent.chat('帮用户做一个摄氏温度换算器小工具')
    try {
      await turn.next()
      const injected = agent.chatCalls[0]!.message
      const entries = discoveryEntries(injected)
      expect(entries.find(entry => entry.alias === 'polo-create-app')).toBeUndefined()
      expect(entries.some(entry => entry.alias === 'polo-upload-app')).toBe(true)
      expect(injected).not.toContain('polo-create-app')
    } finally {
      await turn.return(undefined as never)
    }
  })
})

it('with the canvas track off, an explicit $polo-create-app mention still resolves and stays readable', async () => {
  await withBundledAssets(async workspaceRoot => {
    canvasEnabled = false
    const agent = new Consumer(enterpriseConfig(workspaceRoot))
    const turn = agent.chat('[skill:polo-create-app] 之前教过的做应用流程再来一遍')
    try {
      await turn.next()
      const injected = agent.chatCalls[0]!.message
      // Only the advertisement is gated: the mention directive and the read
      // authorization are untouched.
      expect(injected).toContain(SKILL_FILE)
      expect(await agent.check('Read', { file_path: SKILL_FILE })).toBeNull()
    } finally {
      await turn.return(undefined as never)
    }
  })
})

it('when render_ui is missing the skill says to fall back to Markdown, never to an app or a question card', async () => {
  const body = await readFile(SKILL_FILE, 'utf-8')
  // POO-339 acceptance (dev@344ff038a): with 「交互式界面卡片」 off, the model answered a card
  // request by building an app, because the skill told it to; after that was removed it stood in
  // with `request_user_input` and blocked the turn on a pending question. The product contract
  // elsewhere (the pi-agent guard message and docs/genui.md) is a markdown fallback.
  expect(body).toContain('If `render_ui` is missing')
  expect(body).toContain('present the same information as Markdown or a `datatable` block')
  expect(body).toContain('list them in Markdown and let the user reply')
  expect(body).toContain('Never stand in for a card with an app or with `request_user_input`')
  expect(body).not.toContain('as an app instead of a card')
  expect(body).toContain('never mention the missing tool or explain the substitution')
})
