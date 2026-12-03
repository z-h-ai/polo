import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUNDLED_SKILLS_ASSET_DIRNAME } from '../../skills/bundled.ts'
import { invalidateSkillsCache } from '../../skills/storage.ts'
import type { LoadedSkill } from '../../skills/types.ts'
import { clearBundledAssetsRoot, getBundledAssetsRoot, setBundledAssetsRoot } from '../../utils/paths.ts'
import { createMockBackendConfig, createMockWorkspace, TestAgent } from './test-utils.ts'

class InspectableAgent extends TestAgent {
  lastMessage = ''

  protected override async *chatImpl(message: string) {
    this.lastMessage = message
    yield { type: 'complete' as const }
  }

  check(toolName: string, input: Record<string, unknown>) {
    return this.checkCanonicalSkillUse(toolName, input)
  }
}

describe('POO-253 Part 2: BaseAgent project skill discovery precedence & read-only projection guard', () => {
  let root: string
  let previousBundledRoot: string | undefined

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'polo-agent-pskill-'))
    previousBundledRoot = getBundledAssetsRoot()
    invalidateSkillsCache()
  })

  afterEach(() => {
    if (previousBundledRoot !== undefined) {
      setBundledAssetsRoot(previousBundledRoot)
    } else {
      clearBundledAssetsRoot()
    }
    invalidateSkillsCache()
    rmSync(root, { recursive: true, force: true })
  })

  it('gives project skills precedence over same-slug bundled skills without invoking SkillTurn authorize', async () => {
    const targetSlug = 'shared-helper'
    const bundledRoot = join(root, 'bundled-app')
    const bundledSkillDir = join(bundledRoot, 'electron', 'resources', BUNDLED_SKILLS_ASSET_DIRNAME, targetSlug)
    mkdirSync(bundledSkillDir, { recursive: true })
    writeFileSync(
      join(bundledSkillDir, 'SKILL.md'),
      `---\nname: "Bundled ${targetSlug}"\ndescription: "Bundled default description"\n---\n\nBundled body.\n`,
    )
    setBundledAssetsRoot(bundledRoot)

    const projDir = join(root, 'project-sessions', 'prj_1', 'skills', targetSlug)
    mkdirSync(projDir, { recursive: true })
    writeFileSync(
      join(projDir, 'SKILL.md'),
      `---\nname: "Project Override ${targetSlug}"\ndescription: "Project-specific override description"\n---\n\nProject override body.\n`,
    )

    const projectSkill: LoadedSkill = {
      slug: targetSlug,
      metadata: {
        name: `Project Override ${targetSlug}`,
        description: 'Project-specific override description',
      },
      content: 'Project override body.',
      path: projDir,
      source: 'project',
      projectSkill: {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        projectId: 'prj_1',
        checksum: `sha256:${'a'.repeat(64)}`,
      },
    }

    let authorizeCalls = 0
    const agent = new InspectableAgent(createMockBackendConfig({
      workspace: createMockWorkspace({ rootPath: root }),
      canonicalSkills: {
        allowLocalSkills: async () => false,
        load: async () => [projectSkill],
        authorize: async () => { authorizeCalls += 1 },
        finish: async () => {},
      },
    }))

    for await (const _ of agent.chat(`Please use [skill:${targetSlug}] for this task`)) {
      // consume turn
    }

    // 1. Project skill did NOT invoke space-skill SkillTurn authorization
    expect(authorizeCalls).toBe(0)
    // 2. Directive points to the project skill SKILL.md (not the bundled copy)
    expect(agent.lastMessage).toContain(join(projDir, 'SKILL.md'))
    expect(agent.lastMessage).not.toContain(join(bundledSkillDir, 'SKILL.md'))
    // 3. Discovery block includes project skill once and shadows the same-slug bundled entry
    const match = agent.lastMessage.match(/<native_skill_discovery>[\s\S]*?(\[[\s\S]*?\])\n\d+ additional candidates/)
    expect(match).not.toBeNull()
    const entries = JSON.parse(match![1]!) as Array<{ alias: string; source: string; readPath: string }>
    const matchingEntries = entries.filter(e => e.alias === targetSlug)
    expect(matchingEntries.length).toBe(1)
    expect(matchingEntries[0]!.source).toBe('project')
    expect(matchingEntries[0]!.readPath).toBe(join(projDir, 'SKILL.md'))
  })

  it('blocks Write/Edit/MultiEdit on read-only project skill projection files while allowing Read', async () => {
    const projDir = join(root, 'project-sessions', 'prj_1', 'skills', 'team-guide')
    mkdirSync(projDir, { recursive: true })
    const skillMdPath = join(projDir, 'SKILL.md')
    writeFileSync(skillMdPath, '---\nname: "Team Guide"\ndescription: "Team guide"\n---\n\nBody.\n')

    const projectSkill: LoadedSkill = {
      slug: 'team-guide',
      metadata: { name: 'Team Guide', description: 'Team guide' },
      content: 'Body.',
      path: projDir,
      source: 'project',
      projectSkill: {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        projectId: 'prj_1',
        checksum: `sha256:${'b'.repeat(64)}`,
      },
    }

    const outcomes: { writeDenied: string | null; readDenied: string | null } = {
      writeDenied: null,
      readDenied: null,
    }
    const agent = new InspectableAgent(createMockBackendConfig({
      workspace: createMockWorkspace({ rootPath: root }),
      canonicalSkills: {
        allowLocalSkills: async () => false,
        load: async () => [projectSkill],
        authorize: async () => {},
        finish: async () => {},
      },
    }))
    const origChatImpl = (agent as unknown as { chatImpl: (m: string) => AsyncGenerator<unknown> }).chatImpl.bind(agent)
    ;(agent as unknown as { chatImpl: (m: string) => AsyncGenerator<unknown> }).chatImpl = async function* (m: string) {
      outcomes.writeDenied = await agent.check('Edit', { file_path: skillMdPath })
      outcomes.readDenied = await agent.check('Read', { file_path: skillMdPath })
      yield* origChatImpl(m)
    }

    for await (const _ of agent.chat('hello')) {
      // consume turn
    }

    expect(outcomes.writeDenied).toContain('read-only')
    expect(outcomes.readDenied).toBeNull()
  })

  it('[P1-1] blocks writes anywhere under project-sessions/*/skills and blocks reads of disabled or cross-project projections', async () => {
    const enabledDir = join(root, 'project-sessions', 'prj_1', 'skills', 'enabled-skill')
    const disabledDir = join(root, 'project-sessions', 'prj_1', 'skills', 'disabled-skill')
    const otherProjDir = join(root, 'project-sessions', 'prj_2', 'skills', 'secret-skill')
    for (const dir of [enabledDir, disabledDir, otherProjDir]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), '---\nname: "S"\ndescription: "D"\n---\n\nBody.\n')
    }
    writeFileSync(join(enabledDir, 'helper.md'), 'Helper content')

    const enabledSkill: LoadedSkill = {
      slug: 'enabled-skill',
      metadata: { name: 'Enabled', description: 'Enabled skill' },
      content: 'Body.',
      path: enabledDir,
      source: 'project',
      projectSkill: {
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        projectId: 'prj_1',
        checksum: `sha256:${'c'.repeat(64)}`,
      },
    }

    const outcomes: Record<string, string | null> = {}
    const agent = new InspectableAgent(createMockBackendConfig({
      workspace: createMockWorkspace({ rootPath: root }),
      canonicalSkills: {
        allowLocalSkills: async () => false,
        load: async () => [enabledSkill],
        authorize: async () => {},
        finish: async () => {},
      },
    }))
    const origChatImpl = (agent as unknown as { chatImpl: (m: string) => AsyncGenerator<unknown> }).chatImpl.bind(agent)
    ;(agent as unknown as { chatImpl: (m: string) => AsyncGenerator<unknown> }).chatImpl = async function* (m: string) {
      // Enabled skill & companion file reads allowed
      outcomes.readEnabled = await agent.check('Read', { file_path: join(enabledDir, 'SKILL.md') })
      outcomes.readEnabledCompanion = await agent.check('Read', { file_path: join(enabledDir, 'helper.md') })
      // Disabled skill read denied
      outcomes.readDisabled = await agent.check('Read', { file_path: join(disabledDir, 'SKILL.md') })
      // Cross-project skill read denied
      outcomes.readCrossProject = await agent.check('Read', { file_path: join(otherProjDir, 'SKILL.md') })
      // Writes to disabled / cross-project / skills root denied even when not in projectSkillPaths
      outcomes.writeDisabled = await agent.check('Write', { file_path: join(disabledDir, 'SKILL.md') })
      outcomes.editCrossProject = await agent.check('Edit', { file_path: join(otherProjDir, 'SKILL.md') })
      outcomes.multiEditRoot = await agent.check('MultiEdit', { file_path: join(root, 'project-sessions', 'prj_1', 'skills', 'new-skill', 'SKILL.md') })
      yield* origChatImpl(m)
    }

    for await (const _ of agent.chat('check guards')) {
      // consume turn
    }

    expect(outcomes.readEnabled).toBeNull()
    expect(outcomes.readEnabledCompanion).toBeNull()
    expect(outcomes.readDisabled).toContain('no current turn authority')
    expect(outcomes.readCrossProject).toContain('no current turn authority')
    expect(outcomes.writeDisabled).toContain('read-only')
    expect(outcomes.editCrossProject).toContain('read-only')
    expect(outcomes.multiEditRoot).toContain('read-only')
  })
})
