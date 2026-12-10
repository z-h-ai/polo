import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n/setupI18n'

GlobalRegistrator.register()
setupI18n()

mock.module('@/components/ui/entity-panel', () => ({
  EntityPanel: ({ items, mapItem }: {
    items: unknown[]
    mapItem: (item: unknown) => { title: ReactNode; badges?: ReactNode }
  }) => createElement(
    'div',
    null,
    ...items.map((item, index) => {
      const mapped = mapItem(item)
      return createElement('div', { key: index }, mapped.title, mapped.badges)
    }),
  ),
}))
mock.module('@/components/ui/entity-list-empty', () => ({
  EntityListEmptyScreen: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}))
mock.module('@/components/ui/skill-avatar', () => ({
  SkillAvatar: () => createElement('span'),
}))
mock.module('@/components/app-shell/SkillMenu', () => ({
  SkillMenu: () => createElement('span'),
}))
mock.module('@/components/app-shell/SendResourceToWorkspaceDialog', () => ({
  SendResourceToWorkspaceDialog: () => null,
}))
mock.module('@/components/ui/EditPopover', () => ({
  EditPopover: () => null,
  getEditConfig: () => ({}),
}))
// POO-306: the @-candidate half of this proof drives the generic mention
// menu, whose module graph reaches the Vite-only pdfjs leaves — cut them
// (same stubs as mention-menu.test.ts).
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@/context/AppShellContext', () => ({
  useActiveWorkspace: () => ({ remoteServer: false }),
  useAppShellContext: () => ({
    workspaces: [{ id: 'workspace-one' }],
    activeWorkspaceId: 'workspace-one',
  }),
}))

const { cleanup, render, screen } = await import('@testing-library/react')
const { SkillsListPanel } = await import('../../app-shell/SkillsListPanel')
// POO-306 D5 rewrote skill-mention-menu.tsx into the project-scope `$` panel
// (ProjectCallableSkill rows — personal skills never appear there, so the
// creator-safety badge surface lives only in the generic `@` menu now). The
// @-candidate half of this proof therefore drives InlineMentionMenu.
const { InlineMentionMenu } = await import('../mention-menu')

const skill = {
  slug: 'review-skill',
  metadata: { name: 'Review Skill', description: 'Review.' },
  content: 'Instructions.',
  path: '/workspace/skills/review-skill',
  source: 'workspace' as const,
  creatorSafetyCheckStatus: 'failed' as const,
  creatorInstallation: {
    artifactId: 'artifact-one',
    organizationId: 'organization-one',
    slug: 'review-skill',
    version: '1.0.0',
    archiveChecksum: 'a'.repeat(64),
    contentDigest: 'b'.repeat(64),
    installedAt: '2026-07-30T00:00:00.000Z',
    lastKnownStatus: 'active' as const,
    lastCheckedAt: new Date().toISOString(),
  },
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  // SkillsListPanel reads the managed-skill enablement inventory (POO-106 S1).
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      listManagedSkills: async () => ({
        ok: true as const,
        workspaceId: 'workspace-one',
        revision: 0,
        items: [],
      }),
      onSkillsChanged: () => () => {},
    },
  })
})

afterEach(() => {
  cleanup()
})

function withI18n(node: ReactNode) {
  return createElement(I18nextProvider, { i18n }, node)
}

describe('Creator Skill failed safety surfaces', () => {
  it('renders the failed current check in the Skill list and @ candidate', () => {
    render(withI18n(createElement(SkillsListPanel, {
      skills: [skill],
      onDeleteSkill: () => {},
      onSkillClick: () => {},
      workspaceId: 'workspace-one',
    })))
    expect(screen.getByText('Safety status could not be refreshed')).toBeTruthy()

    cleanup()
    render(withI18n(createElement(InlineMentionMenu, {
      open: true,
      onOpenChange: () => {},
      sections: [{
        id: 'skills',
        label: 'Skills',
        items: [{
          id: skill.slug,
          type: 'skill' as const,
          label: skill.metadata.name,
          description: skill.metadata.description,
          skill,
        }],
      }],
      onSelect: () => {},
      position: { x: 100, y: 100 },
      workspaceId: 'workspace-one',
    })))
    expect(screen.getByText('Safety status could not be refreshed')).toBeTruthy()
  })
})
