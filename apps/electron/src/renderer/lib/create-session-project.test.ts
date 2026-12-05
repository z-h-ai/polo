import { afterEach, describe, expect, it } from 'bun:test'
import type { ActiveProjectRef } from '@/components/projects/projects-bus'

// POO-269 D10: session creation rides the entered project in EVERY committed
// space (personal and enterprise alike); null windows carry nothing. The
// helpers run against the REAL projects-bus so the scope fencing (account +
// committed space stamp) is exercised, not assumed.
const { setActiveProject } = await import('@/components/projects/projects-bus')
const { resolveCreationActiveProject, attachProjectToCreateOptions } = await import('./create-session-project')

const ACTIVE_PROJECT: ActiveProjectRef = {
  accountId: 'account-a',
  organizationProductSpaceId: 'space-personal',
  organizationEnterpriseId: '',
  projectId: 'prj-personal-1',
  name: '默认项目',
  purpose: '个人项目的用途',
  instructions: '个人项目的指令',
  myRole: 'owner',
}

afterEach(() => {
  setActiveProject(null)
})

describe('resolveCreationActiveProject (POO-269 D10 creation gate)', () => {
  it('answers the bus-scoped active project in a personal committed space', () => {
    setActiveProject(ACTIVE_PROJECT)
    expect(resolveCreationActiveProject({ id: 'space-personal' }, 'account-a')).toBe(ACTIVE_PROJECT)
  })

  it('answers the bus-scoped active project in an enterprise committed space too', () => {
    setActiveProject({ ...ACTIVE_PROJECT, organizationProductSpaceId: 'space-ent', organizationEnterpriseId: 'ent-1' })
    expect(resolveCreationActiveProject({ id: 'space-ent' }, 'account-a')).toMatchObject({ projectId: 'prj-personal-1' })
  })

  it('answers null for a stale scope read (other space / other account)', () => {
    setActiveProject(ACTIVE_PROJECT)
    expect(resolveCreationActiveProject({ id: 'space-other' }, 'account-a')).toBeNull()
    expect(resolveCreationActiveProject({ id: 'space-personal' }, 'account-b')).toBeNull()
  })

  it('answers null outside a committed space (null window / CLI / pre-hydration)', () => {
    setActiveProject(ACTIVE_PROJECT)
    expect(resolveCreationActiveProject(null, 'account-a')).toBeNull()
    expect(resolveCreationActiveProject(undefined, 'account-a')).toBeNull()
  })

  it('answers null without a signed-in account, even in a committed space', () => {
    setActiveProject(ACTIVE_PROJECT)
    expect(resolveCreationActiveProject({ id: 'space-personal' }, null)).toBeNull()
    expect(resolveCreationActiveProject({ id: 'space-personal' }, undefined)).toBeNull()
  })
})

describe('attachProjectToCreateOptions (POO-269 D10 attachment shape)', () => {
  it('attaches projectId + the full projectContext snapshot, preserving other options', () => {
    const attached = attachProjectToCreateOptions({ name: 'New chat', model: 'fast' }, ACTIVE_PROJECT)
    expect(attached).toEqual({
      name: 'New chat',
      model: 'fast',
      projectId: 'prj-personal-1',
      projectContext: {
        name: '默认项目',
        purpose: '个人项目的用途',
        instructions: '个人项目的指令',
      },
    })
  })

  it('omits empty purpose/instructions keys instead of writing undefined', () => {
    const attached = attachProjectToCreateOptions(undefined, { ...ACTIVE_PROJECT, purpose: undefined, instructions: undefined })
    // toStrictEqual: Bun's toEqual ignores undefined-valued keys, so it could
    // not tell "key omitted" from "key written as undefined" here.
    expect(attached).toStrictEqual({
      projectId: 'prj-personal-1',
      projectContext: { name: '默认项目' },
    })
    expect(attached && Object.keys(attached.projectContext ?? {})).toStrictEqual(['name'])
  })

  it('passes the options through untouched without an active project', () => {
    const options = { name: 'New chat' } as const
    expect(attachProjectToCreateOptions(options, null)).toBe(options)
    expect(attachProjectToCreateOptions(undefined, null)).toBeUndefined()
  })
})
