import { expect, it } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TestAgent, createMockBackendConfig, createMockWorkspace } from './test-utils.ts'
import { clearBundledAssetsRoot, getBundledAssetsRoot, setBundledAssetsRoot } from '../../utils/paths.ts'

class Consumer extends TestAgent {
  check(tool: string, input: Record<string, unknown>) { return this.checkCanonicalSkillUse(tool, input) }
}

it('the create-app Skill ships bundled, is listed in discovery, and its body is not injected into every turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polo-create-app-discovery-'))
  const saved = getBundledAssetsRoot()
  const assets = fileURLToPath(new URL('../../../../../apps/electron', import.meta.url))
  const skillFile = join(assets, 'resources/builtin-skills/polo-create-app/SKILL.md')
  const body = await readFile(skillFile, 'utf-8')
  try {
    setBundledAssetsRoot(assets)
    // Bundled guidance remains available even when enterprise policy disables local Skills.
    const agent = new Consumer(createMockBackendConfig({
      workspace: createMockWorkspace({ rootPath: root }),
      canonicalSkills: { allowLocalSkills: async () => false, load: async () => [], authorize: async () => {}, finish: async () => {} },
    }))
    const turn = agent.chat('帮用户做一个摄氏温度换算器小工具')
    try {
      await turn.next()
      const injected = agent.chatCalls[0]!.message
      const block = injected.match(/<native_skill_discovery>([\s\S]*?)<\/native_skill_discovery>/)?.[1]
      expect(block).toBeDefined()
      const jsonLine = block!.split('\n').find(line => line.startsWith('['))
      expect(jsonLine).toBeDefined()
      const entries = JSON.parse(jsonLine!) as Array<{ alias: string; readPath: string; source: string }>
      const createApp = entries.find(entry => entry.alias === 'polo-create-app')
      expect(createApp).toBeDefined()
      expect(createApp!.source).toBe('bundled')
      expect(createApp!.readPath.endsWith('polo-create-app/SKILL.md')).toBe(true)
      expect(injected).not.toContain(body)
      expect(injected).not.toContain('## How to choose')
      expect(await agent.check('Read', { file_path: skillFile })).toBeNull()
    } finally {
      await turn.return(undefined as never)
    }
  } finally {
    if (saved === undefined) clearBundledAssetsRoot()
    else setBundledAssetsRoot(saved)
    await rm(root, { recursive: true, force: true })
  }
})
