import { expect, it, describe, beforeEach, afterEach } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TestAgent, createMockBackendConfig, createMockWorkspace, collectEvents } from './test-utils.ts'
import type { LoadedSkill } from '../../skills/types.ts'
import type { ChatOptions } from '../backend/types.ts'

/**
 * POO-293 — `BaseAgent.chat({ satisfiedSkillSlugs })`.
 *
 * Slugs whose SKILL.md body the server already inlined into the turn's
 * message skip the read-first path (no prerequisite, no directive) but keep
 * the `[skill:x]` → `[Mentioned skill: …]` rewrite and the turn admission
 * via `checkCanonicalSkillUse`. Satisfied slugs are also removed from
 * `missingSkills` — the server owns them, so the agent must not fail the
 * turn with `Skill(s) not found`. Without the option, every path is
 * byte-for-byte the old behavior.
 */

async function makeSkill(root: string, slug: string, name: string): Promise<LoadedSkill> {
  const path = join(root, slug)
  await mkdir(path, { recursive: true })
  await writeFile(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} instructions.\n---\n${name} body`)
  return {
    slug,
    metadata: { name, description: `${name} instructions.` },
    content: `${name} body`,
    source: 'project',
    path,
    projectSkill: { id: `id-${slug}`, projectId: 'prj_1', checksum: 'sha256:' + 'a'.repeat(64) },
  }
}

/** First `checkPrerequisites('Bash')` probe: blocks iff a skill prerequisite is pending. */
function skillPrerequisiteBlockReason(agent: TestAgent): string | undefined {
  const result = (agent as unknown as { prerequisiteManager: { checkPrerequisites: (tool: string) => { allowed: boolean; blockReason?: string } } })
    .prerequisiteManager.checkPrerequisites('Bash')
  return result.allowed ? undefined : result.blockReason
}

describe('BaseAgent chat with satisfiedSkillSlugs (POO-293)', () => {
  let root: string
  let alpha: LoadedSkill
  let beta: LoadedSkill

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'base-agent-skill-mentions-'))
    alpha = await makeSkill(root, 'alpha', 'Alpha')
    beta = await makeSkill(root, 'beta', 'Beta')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  function makeAgent(skills: LoadedSkill[]): TestAgent {
    return new TestAgent(createMockBackendConfig({
      workspace: createMockWorkspace({ rootPath: root }),
      canonicalSkills: { load: async () => skills, authorize: async () => {}, finish: async () => {} },
    }))
  }

  it('a satisfied skill gets no prerequisite and no directive, the other skill keeps the original path, mentions are still rewritten', async () => {
    const agent = makeAgent([alpha, beta])
    const options: ChatOptions = { satisfiedSkillSlugs: ['alpha'] }
    const events = await collectEvents(agent.chat(`[skill:alpha] and [skill:beta] do things`, undefined, options))

    expect(events.some(event => event.type === 'error')).toBe(false)
    expect(events[events.length - 1]?.type).toBe('complete')
    const sent = agent.chatCalls[0]!.message
    // Beta still rides the read-first directive…
    expect(sent).toContain('(skill: beta)')
    expect(sent).toContain(join(beta.path, 'SKILL.md'))
    // …alpha does not. (Alpha's path still appears in the per-turn discovery
    // list — that injection is unchanged; the assertion targets the directive.)
    expect(sent).not.toContain('(skill: alpha)')
    const directive = sent.slice(sent.indexOf('you MUST read the following skill instruction files'), sent.indexOf('Do not take any other action'))
    expect(directive).toContain(join(beta.path, 'SKILL.md'))
    expect(directive).not.toContain(join(alpha.path, 'SKILL.md'))
    // The mention rewrite is unchanged for both.
    expect(sent).toContain('[Mentioned skill: Alpha (slug: alpha)]')
    expect(sent).toContain('[Mentioned skill: Beta (slug: beta)]')
    // Prerequisites: only beta pending (first probe blocks with beta's path).
    const blockReason = skillPrerequisiteBlockReason(agent)
    expect(blockReason).toContain(join(beta.path, 'SKILL.md'))
    expect(blockReason).not.toContain(join(alpha.path, 'SKILL.md'))
  })

  it('without the option both mentioned skills register prerequisites and appear in the directive (unchanged behavior)', async () => {
    const agent = makeAgent([alpha, beta])
    const events = await collectEvents(agent.chat(`[skill:alpha] and [skill:beta] do things`))

    expect(events.some(event => event.type === 'error')).toBe(false)
    const sent = agent.chatCalls[0]!.message
    expect(sent).toContain('(skill: alpha)')
    expect(sent).toContain('(skill: beta)')
    const blockReason = skillPrerequisiteBlockReason(agent)
    expect(blockReason).toContain(join(alpha.path, 'SKILL.md'))
    expect(blockReason).toContain(join(beta.path, 'SKILL.md'))
  })

  it('a satisfied slug is removed from missingSkills instead of failing the turn', async () => {
    // The agent's own loader knows nothing about alpha (e.g. it was disabled
    // between the server's send-time catalog read and this turn) — the
    // server inlined the body anyway, so the agent must not report it.
    const agent = makeAgent([])
    const events = await collectEvents(agent.chat(`[skill:alpha] inspect`, undefined, { satisfiedSkillSlugs: ['alpha'] }))

    expect(events.some(event => event.type === 'error')).toBe(false)
    expect(events[events.length - 1]?.type).toBe('complete')
    expect(agent.chatCalls[0]!.message).toContain('[Mentioned skill: alpha (slug: alpha)]')
    expect(skillPrerequisiteBlockReason(agent)).toBeUndefined()
  })

  it('satisfied removal is not a blanket pass: other missing skills still fail the turn', async () => {
    const agent = makeAgent([])
    const events = await collectEvents(agent.chat(`[skill:alpha] and [skill:ghost]`, undefined, { satisfiedSkillSlugs: ['alpha'] }))

    const error = events.find(event => event.type === 'error')
    expect(error).toBeDefined()
    expect((error as { message: string }).message).toBe('Skill(s) not found: ghost')
    expect(agent.chatCalls).toHaveLength(0)
  })

  it('without the option a missing skill keeps failing (unchanged behavior)', async () => {
    const agent = makeAgent([])
    const events = await collectEvents(agent.chat(`[skill:ghost] inspect`))

    const error = events.find(event => event.type === 'error')
    expect(error).toBeDefined()
    expect((error as { message: string }).message).toBe('Skill(s) not found: ghost')
  })
})

describe('BaseAgent chat with unavailableSkillSlugs (POO-293)', () => {
  let root: string
  let alpha: LoadedSkill
  let beta: LoadedSkill

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'base-agent-skill-mentions-'))
    alpha = await makeSkill(root, 'alpha', 'Alpha')
    beta = await makeSkill(root, 'beta', 'Beta')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  function makeAgent(skills: LoadedSkill[]): TestAgent {
    return new TestAgent(createMockBackendConfig({
      workspace: createMockWorkspace({ rootPath: root }),
      canonicalSkills: { load: async () => skills, authorize: async () => {}, finish: async () => {} },
    }))
  }

  it('an unavailable slug never fails the turn: no error, no prerequisite, no directive, mention still rewritten', async () => {
    // The agent's own loader knows nothing about the slug (the server already
    // classified it as disabled / not_found and explained it in the message).
    const agent = makeAgent([])
    const events = await collectEvents(agent.chat(`[skill:turned-off] inspect`, undefined, { unavailableSkillSlugs: ['turned-off'] }))

    expect(events.some(event => event.type === 'error')).toBe(false)
    expect(events[events.length - 1]?.type).toBe('complete')
    expect(agent.chatCalls).toHaveLength(1)
    expect(agent.chatCalls[0]!.message).toContain('[Mentioned skill: turned-off (slug: turned-off)]')
    expect(agent.chatCalls[0]!.message).not.toContain('(skill: turned-off)')
    expect(skillPrerequisiteBlockReason(agent)).toBeUndefined()
  })

  it('satisfied and unavailable lists compose: satisfied skips prerequisites, the turn keeps running', async () => {
    const agent = makeAgent([])
    const events = await collectEvents(agent.chat(`[skill:alpha] and [skill:turned-off] inspect`, undefined, {
      satisfiedSkillSlugs: ['alpha'],
      unavailableSkillSlugs: ['turned-off'],
    }))

    expect(events.some(event => event.type === 'error')).toBe(false)
    expect(events[events.length - 1]?.type).toBe('complete')
    expect(agent.chatCalls).toHaveLength(1)
    const sent = agent.chatCalls[0]!.message
    // Neither slug resolves agent-side, so the rewrite carries the raw slug.
    expect(sent).toContain('[Mentioned skill: alpha (slug: alpha)]')
    expect(sent).toContain('[Mentioned skill: turned-off (slug: turned-off)]')
    expect(sent).not.toContain('(skill: alpha)')
    expect(sent).not.toContain('(skill: turned-off)')
    expect(skillPrerequisiteBlockReason(agent)).toBeUndefined()
  })

  it('a slug on neither list still fails the turn and the error lists only it', async () => {
    const agent = makeAgent([])
    const events = await collectEvents(agent.chat(`[skill:turned-off] and [skill:ghost]`, undefined, { unavailableSkillSlugs: ['turned-off'] }))

    const error = events.find(event => event.type === 'error')
    expect(error).toBeDefined()
    expect((error as { message: string }).message).toBe('Skill(s) not found: ghost')
    expect(agent.chatCalls).toHaveLength(0)
  })

  it('without the option a missing skill keeps failing (unchanged behavior)', async () => {
    const agent = makeAgent([])
    const events = await collectEvents(agent.chat(`[skill:ghost] inspect`))

    const error = events.find(event => event.type === 'error')
    expect(error).toBeDefined()
    expect((error as { message: string }).message).toBe('Skill(s) not found: ghost')
  })
})
