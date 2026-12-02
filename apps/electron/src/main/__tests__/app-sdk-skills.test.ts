import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadBundledAppSkills, MAX_BUNDLED_SKILL_BYTES } from '../app-sdk-skills'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempBundle(): string {
  const dir = mkdtempSync(join(tmpdir(), 'polo-sdk-skills-'))
  tempDirs.push(dir)
  return dir
}

function createFourSkillBundleFixture(): string {
  const bundle = makeTempBundle()
  const skillsRoot = join(bundle, 'skills')
  const fixtureSkills = [
    { slug: 'image-to-editable-ui', name: 'image-to-editable-ui', description: 'Convert reference design images into editable HTML/CSS UI', body: '# Image to Editable UI\nUse polo_image_crop to extract assets.' },
    { slug: 'imagegen-frontend-web', name: 'imagegen-frontend-web', description: 'Generate visual web assets and frontend pages', body: '# Imagegen Frontend Web\nUse polo_image_batch for cohesive assets.' },
    { slug: 'polo-airdrop-deploy', name: 'polo-airdrop-deploy', description: 'Deploy static web apps to Polo AirDrop', body: '# Polo AirDrop Deploy\nUse polo_publish_airdrop to publish.' },
    { slug: 'product-maker', name: 'product-maker', description: 'End-to-end product maker workflow', body: '# 全能制作师\nBuild, preview, and ship complete static apps.' },
  ]
  for (const skill of fixtureSkills) {
    const dir = join(skillsRoot, skill.slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n${skill.body}\n`,
      'utf8',
    )
  }
  return bundle
}

describe('POO-242: app-sdk-skills bundled loader', () => {
  test('loads all 4 bundled Skills from self-contained fixture and formats canonical discovery prompt', async () => {
    const fixtureBundle = createFourSkillBundleFixture()
    const loaded = await loadBundledAppSkills(fixtureBundle, { message: '做一个游戏并上线' })
    expect(loaded.skillsDir).toBeTruthy()
    expect(loaded.diagnostics).toEqual([])
    expect(loaded.skills).toHaveLength(4)
    expect(loaded.summaries.map(s => s.slug)).toEqual([
      'image-to-editable-ui',
      'imagegen-frontend-web',
      'polo-airdrop-deploy',
      'product-maker',
    ])
    for (const skill of loaded.skills) {
      expect(skill.source).toBe('bundled')
      expect(skill.metadata.name.length).toBeGreaterThan(0)
      expect(skill.metadata.description.length).toBeGreaterThan(0)
      expect(skill.skillFilePath.endsWith('SKILL.md')).toBe(true)
    }
    expect(loaded.discoveryPrompt).toContain('<native_skill_discovery>')
    expect(loaded.discoveryPrompt).toContain('"source":"bundled"')
    expect(loaded.discoveryPrompt).toContain('product-maker')
    expect(loaded.discoveryPrompt).toContain('polo-airdrop-deploy')
    expect(loaded.discoveryPrompt).toContain('imagegen-frontend-web')
    expect(loaded.discoveryPrompt).toContain('image-to-editable-ui')
  })

  test('rejects symlinks (root, subdir, and SKILL.md), invalid slugs, invalid frontmatter, and oversized files', async () => {
    const bundle = makeTempBundle()
    const outside = makeTempBundle()
    const outsideSkill = join(outside, 'secret-skill')
    mkdirSync(outsideSkill, { recursive: true })
    writeFileSync(join(outsideSkill, 'SKILL.md'), '---\nname: secret\ndescription: secret\n---\nSecret body\n')

    const skillsRoot = join(bundle, 'skills')
    mkdirSync(skillsRoot, { recursive: true })

    // 1. Valid skill
    mkdirSync(join(skillsRoot, 'good-skill'))
    writeFileSync(join(skillsRoot, 'good-skill', 'SKILL.md'), '---\nname: Good Skill\ndescription: Valid bundled skill\n---\nInstructions here.\n')

    // 2. Invalid slug
    mkdirSync(join(skillsRoot, 'Bad_Slug'))
    writeFileSync(join(skillsRoot, 'Bad_Slug', 'SKILL.md'), '---\nname: Bad\ndescription: Invalid slug\n---\nBody\n')

    // 3. Symlinked skill directory
    symlinkSync(outsideSkill, join(skillsRoot, 'symlink-dir'))

    // 4. Symlinked SKILL.md inside real directory
    mkdirSync(join(skillsRoot, 'symlink-file'))
    symlinkSync(join(outsideSkill, 'SKILL.md'), join(skillsRoot, 'symlink-file', 'SKILL.md'))

    // 5. Oversized SKILL.md (> 256 KiB)
    mkdirSync(join(skillsRoot, 'huge-skill'))
    writeFileSync(
      join(skillsRoot, 'huge-skill', 'SKILL.md'),
      `---\nname: Huge\ndescription: Too large\n---\n${'a'.repeat(MAX_BUNDLED_SKILL_BYTES + 100)}`,
    )

    // 6. Missing description in frontmatter
    mkdirSync(join(skillsRoot, 'broken-meta'))
    writeFileSync(join(skillsRoot, 'broken-meta', 'SKILL.md'), '---\nname: Broken\n---\nNo description\n')

    const loaded = await loadBundledAppSkills(bundle)
    expect(loaded.summaries).toEqual([
      { slug: 'good-skill', name: 'Good Skill', description: 'Valid bundled skill' },
    ])
    expect(loaded.diagnostics.length).toBeGreaterThanOrEqual(5)

    // Symlinked top-level skills/ directory must be refused entirely.
    const symlinkBundle = makeTempBundle()
    symlinkSync(skillsRoot, join(symlinkBundle, 'skills'))
    const refused = await loadBundledAppSkills(symlinkBundle)
    expect(refused.skills).toEqual([])
    expect(refused.skillsDir).toBeNull()
    expect(refused.diagnostics[0]).toContain('symbolic link')
  })

  test('returns empty result cleanly when bundle has no skills/ directory', async () => {
    const bundle = makeTempBundle()
    const loaded = await loadBundledAppSkills(bundle)
    expect(loaded).toEqual({
      skillsDir: null,
      skills: [],
      summaries: [],
      discoveryPrompt: '',
      diagnostics: [],
    })
  })
})
