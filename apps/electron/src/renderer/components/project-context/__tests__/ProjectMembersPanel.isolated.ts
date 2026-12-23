import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import {
  PmAddProjectMembersInputSchema,
  PmListProjectMembersInputSchema,
  PmRemoveProjectMemberInputSchema,
  PmUpdateProjectMemberInputSchema,
} from '@polo-ai/shared/protocol'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'

/**
 * POO-205 project members PANEL (isolated happy-dom render; rewritten from
 * the POO-196 R3 invitation surface — Spec Q10: members ⊆ the organization
 * roster, invitations RETIRED). Proven contracts:
 *
 * - the overview reads `pm:listProjectMembers` (full snapshot, no paging),
 *   renders role badges + 「我」+ the server count;
 * - a plain member sees NO management affordances; a forbidden read is the
 *   real lost-access face (P10);
 * - 添加成员 reads `pm:listOrganizationColleagues`, hides colleagues who are
 *   ALREADY project members, picks ONE batch role and submits ONE
 *   `pm:addProjectMembers` command whose success triggers the invalidation
 *   re-read that replaces the list (POO-487 P1-1: the legacy-shaped command
 *   answer is never adopted);
 * - per-row role change rides `pm:updateProjectMember`, removal is an
 *   explicit confirm step riding `pm:removeProjectMember`, and the wire's
 *   `prj_last_owner` surfaces as the action error instead of a silent no-op.
 */

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
mock.module('@/components/ui/client-workbench', () => ({
  clientWorkbenchFocusClassName: '',
  clientWorkbenchDialogClassName: '',
  clientWorkbenchOverlayClassName: '',
  clientWorkbenchMenuClassName: '',
  clientWorkbenchPrimaryClassName: '',
  clientWorkbenchButtonClassName: '',
  clientWorkbenchDestructiveClassName: '',
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

GlobalRegistrator.register()
setupI18n()

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { ProjectMembersPanel } = await import('../ProjectMembersPanel')

const SCOPE = {
  accountId: 'account-a',
  productSpaceId: 'space-org',
  organizationEnterpriseId: 'ent-org',
  projectId: 'pj-1',
}

function member(accountId: string, name: string, role: 'owner' | 'manager' | 'member') {
  return { accountId, displayName: name, role, createdAt: '2026-11-08T00:00:00.000Z' }
}

interface Harness {
  listCalls: Array<Record<string, unknown>>
  addCalls: Array<Record<string, unknown>>
  updateCalls: Array<Record<string, unknown>>
  removeCalls: Array<Record<string, unknown>>
  colleagueCalls: Array<Record<string, unknown>>
  listScript: Array<Record<string, unknown> | Error>
  listResponses: Array<Record<string, unknown>>
  addResponse: Record<string, unknown> | Error
  updateResponse: Record<string, unknown> | Error
  removeResponse: Record<string, unknown> | Error
  removeError: { code: string } | null
}

function makeHarness(options: {
  members?: Array<Record<string, unknown>>
  colleagues?: Array<Record<string, unknown>>
  viewer?: 'owner' | 'member'
} = {}): Harness {
  const harness: Harness = {
    listCalls: [],
    addCalls: [],
    updateCalls: [],
    removeCalls: [],
    colleagueCalls: [],
    listScript: [],
    listResponses: [],
    addResponse: {},
    updateResponse: {},
    removeResponse: {},
    removeError: null,
  }
  const baseMembers = options.members ?? [
    // The acting account's own row is the OWNER — the list is the live
    // authority for the management affordances.
    member(SCOPE.accountId, '李明', 'owner'),
    member('owner-1', '王芳', 'member'),
  ]
  harness.listResponses.push({
    contractVersion: 'poo205-contract-r1',
    projectId: SCOPE.projectId,
    members: baseMembers,
  })
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pmListProjectMembers: async (input: Record<string, unknown>) => {
        harness.listCalls.push(input)
        // The wire schemas are .strict(): a UI-only key leaking into the
        // scope (the old viewerRoleHint spread) must fail HERE, before the
        // panel can pass against a laxer mock than the real transport.
        PmListProjectMembersInputSchema.parse(input)
        const scripted = harness.listScript.shift()
        if (scripted instanceof Error) throw scripted
        if (scripted) return scripted
        if (harness.listResponses.length > 1) return harness.listResponses.shift()
        return harness.listResponses[0]
      },
      pmListOrganizationColleagues: async (input: Record<string, unknown>) => {
        harness.colleagueCalls.push(input)
        return {
          contractVersion: 'poo205-contract-r1',
          organizationEnterpriseId: SCOPE.organizationEnterpriseId,
          colleagues: options.colleagues ?? [
            { accountId: 'colleague-1', displayName: '赵六', organizationRole: 'member' },
            { accountId: SCOPE.accountId, displayName: '李明', organizationRole: 'member' },
            { accountId: 'owner-1', displayName: '王芳', organizationRole: 'owner' },
          ],
        }
      },
      pmAddProjectMembers: async (input: Record<string, unknown>) => {
        harness.addCalls.push(input)
        PmAddProjectMembersInputSchema.parse(input)
        if (harness.addResponse instanceof Error) throw harness.addResponse
        const command = input.command as { accountIds: string[]; role: string }
        return {
          contractVersion: 'poo205-contract-r1',
          projectId: SCOPE.projectId,
          members: [
            ...(harness.listResponses[0].members as Array<Record<string, unknown>>),
            ...command.accountIds.map(id => member(id, id === 'colleague-1' ? '赵六' : id, command.role as 'member')),
          ],
        }
      },
      pmUpdateProjectMember: async (input: Record<string, unknown>) => {
        harness.updateCalls.push(input)
        PmUpdateProjectMemberInputSchema.parse(input)
        if (harness.updateResponse instanceof Error) throw harness.updateResponse
        return {
          contractVersion: 'poo205-contract-r1',
          member: member(String(input.targetAccountId), '王芳', input.role as 'manager'),
        }
      },
      pmRemoveProjectMember: async (input: Record<string, unknown>) => {
        harness.removeCalls.push(input)
        PmRemoveProjectMemberInputSchema.parse(input)
        if (harness.removeError) throw Object.assign(new Error(harness.removeError.code), { code: harness.removeError.code })
        // A1/C10 (frozen legacy shape): the DELETE answers the fresh roster —
        // POO-487 P1-1: the panel never adopts it; the success re-reads.
        const roster = harness.listResponses[0].members as Array<Record<string, unknown>>
        return {
          contractVersion: 'poo205-contract-r1',
          projectId: SCOPE.projectId,
          members: roster.filter(row => row.accountId !== input.targetAccountId),
        }
      },
    },
  })
  return harness
}

function fakeRoster(viewerRole: 'owner' | 'manager' | 'member' | null, query = '') {
  return {
    scopeKey: 'test',
    query,
    members: [],
    allMembers: [],
    totalActiveMembers: null,
    viewerRole,
    enterpriseName: null,
    nextCursor: null,
    loading: false,
    loadingMore: false,
    errorKey: null,
    search: () => {},
    loadMore: () => {},
    retry: () => {},
    reload: async () => {},
  }
}

function renderPanel(options: Parameters<typeof makeHarness>[0] & {
  open?: boolean
  viewerRole?: 'owner' | 'manager' | 'member' | null
  harness?: Harness
  rosterQuery?: string
  onMembersChanged?: () => void
} = {}) {
  const harness = options.harness ?? makeHarness(options)
  const onClose = mock(() => {})
  const view = render(createElement(I18nextProvider, { i18n }, createElement(ProjectMembersPanel, {
    open: options.open ?? true,
    mode: 'push',
    scope: SCOPE,
    projectName: '华东区资料库',
    roster: fakeRoster(options.viewerRole ?? 'owner', options.rosterQuery),
    onClose,
    onMembersChanged: options.onMembersChanged,
  }) as unknown as React.ReactElement) as unknown as React.ReactElement)
  return { harness, onClose, view }
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-Hans')
  // POO-383 U4: the members list lives in the module-level shared store —
  // per-file isolation resets it between cases.
  const { resetProjectMembersStoreForTests } = await import('../project-members-store')
  const { resetProjectSigninStateForTests } = await import('../project-signin-state')
  resetProjectMembersStoreForTests()
  resetProjectSigninStateForTests()
})

afterEach(cleanup)

describe('ProjectMembersPanel (POO-205, Spec Q10)', () => {
  it('overview: the project member list renders role badges, 「我」and the server count; nothing of the retired invitation surface survives', async () => {
    renderPanel()
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2))

    expect(screen.getByTestId('project-members-roster-count').textContent).toContain('2')
    const rows = screen.getAllByTestId('project-members-roster-row')
    expect(rows[0]?.getAttribute('data-member-role')).toBe('owner')
    expect(screen.getByTestId('project-members-roster-me').textContent).toBe('我')
    // Management affordances for the owner.
    expect(screen.getByTestId('project-members-invite-action')).toBeTruthy()
    expect(screen.getAllByTestId('project-members-row-manage')).toHaveLength(1) // own row has none
    // The retired invitation surface never reappears.
    expect(screen.queryByTestId('project-members-invitations-entry')).toBeNull()
    expect(screen.queryByTestId('project-members-open-management')).toBeNull()
    expect(document.querySelectorAll('[data-testid="project-members-copy-link"]')).toHaveLength(0)
  })

  it('a plain member sees the same roster with NO management affordances', async () => {
    renderPanel({
      viewerRole: 'member',
      members: [member('owner-1', '王芳', 'owner'), member(SCOPE.accountId, '李明', 'member')],
    })
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2))

    expect(screen.queryByTestId('project-members-invite-action')).toBeNull()
    expect(screen.queryByTestId('project-members-row-manage')).toBeNull()
  })

  it('a forbidden member-list read is the real lost-access face, never a success path', async () => {
    const harness = makeHarness()
    harness.listScript.push(Object.assign(new Error('forbidden'), { code: 'prj_forbidden' }))
    renderPanel({ harness })
    await waitFor(() => expect(screen.getByTestId('project-members-roster-error')).toBeTruthy())

    expect(screen.getByTestId('project-members-roster-error').textContent).toContain('不再有此项目的成员权限')
    expect(screen.queryByTestId('project-members-invite-action')).toBeNull()
  })

  it('添加成员: colleagues load per the org scope, already-members hide, and ONE batch command adds the picked role', async () => {
    const harness = renderPanel()
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2))

    fireEvent.click(screen.getByTestId('project-members-invite-action'))
    await waitFor(() => expect(screen.getByTestId('project-colleagues-page')).toBeTruthy())
    expect(harness.harness.colleagueCalls[0]).toMatchObject({
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      organizationEnterpriseId: SCOPE.organizationEnterpriseId,
    })

    // 王芳/李明 are already project members — only 赵六 is selectable.
    const rows = screen.getAllByTestId('project-colleagues-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.getAttribute('data-account-id')).toBe('colleague-1')

    fireEvent.click(screen.getByTestId('project-colleagues-row-toggle'))
    expect(screen.getByTestId('project-colleagues-selected').textContent).toContain('1')

    // POO-487 P1-1: the command answer is legacy-shaped and never adopted —
    // the success INVALIDATES the snapshot and the panel re-reads. Script the
    // re-read's fresh roster (the added member aboard) BEFORE confirming: the
    // re-read fires the moment the command resolves.
    harness.harness.listScript.push({
      contractVersion: 'poo205-contract-r1',
      projectId: SCOPE.projectId,
      members: [
        ...(harness.harness.listResponses[0].members as Array<Record<string, unknown>>),
        member('colleague-1', '赵六', 'member'),
      ],
    })
    fireEvent.click(screen.getByTestId('project-colleagues-confirm'))

    await waitFor(() => expect(harness.harness.addCalls).toHaveLength(1))
    expect(harness.harness.addCalls[0]).toEqual({
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      organizationEnterpriseId: SCOPE.organizationEnterpriseId,
      projectId: SCOPE.projectId,
      command: { accountIds: ['colleague-1'], role: 'member' },
    })

    // The overview rendered the RE-READ answer (3 rows, 赵六 aboard).
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(3))
    expect(harness.harness.listCalls).toHaveLength(2)
  })

  it('a rejected add surfaces the wire copy in place and keeps the selection page', async () => {
    const harness = renderPanel()
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2))

    fireEvent.click(screen.getByTestId('project-members-invite-action'))
    await waitFor(() => expect(screen.getByTestId('project-colleagues-page')).toBeTruthy())
    fireEvent.click(screen.getByTestId('project-colleagues-row-toggle'))

    harness.harness.addResponse = Object.assign(new Error('not in org'), { code: 'prj_member_not_in_organization' })
    fireEvent.click(screen.getByTestId('project-colleagues-confirm'))

    expect(await screen.findByTestId('project-colleagues-compose-error')).toBeTruthy()
    expect(screen.getByTestId('project-colleagues-compose-error').textContent).toContain('不是本组织成员')
    // The page stays on the directory (selection preserved for a corrected retry).
    expect(screen.getByTestId('project-colleagues-page')).toBeTruthy()
  })

  it('role change rides pm:updateProjectMember and the row follows the invalidation re-read, never the legacy command answer', async () => {
    const harness = renderPanel()
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2))

    // POO-487 P1-1: the command's own answer row (harness: '王芳' personal
    // name) must NOT be painted into the list. The success invalidates the
    // snapshot; script the re-read's authoritative page — the swapped role,
    // and the r4-style space identity to prove the render source.
    harness.harness.listScript.push({
      contractVersion: 'poo196-client-enterprise-r4',
      projectId: SCOPE.projectId,
      members: [
        member(SCOPE.accountId, '李明', 'owner'),
        {
          accountId: 'owner-1',
          displayName: '王芳·华东区空间姓名',
          avatarUrl: '/api/avatars/owner-1?v=aa',
          role: 'manager',
          createdAt: '2026-11-08T00:00:00.000Z',
        },
      ],
    })

    fireEvent.click(screen.getAllByTestId('project-members-row-manage')[0]!)
    const menu = await screen.findByTestId('project-members-role-menu')
    expect(menu.getAttribute('data-account-id')).toBe('owner-1')

    fireEvent.click(menu.querySelector('[data-role="manager"]') as HTMLElement)
    await waitFor(() => expect(harness.harness.updateCalls).toHaveLength(1))
    expect(harness.harness.updateCalls[0]).toEqual({
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      organizationEnterpriseId: SCOPE.organizationEnterpriseId,
      projectId: SCOPE.projectId,
      targetAccountId: 'owner-1',
      role: 'manager',
    })
    await waitFor(() => {
      const row = screen.getAllByTestId('project-members-roster-row')
        .find(candidate => candidate.getAttribute('data-account-id') === 'owner-1')!
      expect(row.getAttribute('data-member-role')).toBe('manager')
      // The rendered row is the RE-READ answer (space name), not the legacy
      // single-row swap of the command's own answer.
      expect(row.textContent).toContain('王芳·华东区空间姓名')
    })
    expect(harness.harness.listCalls).toHaveLength(2)
  })

  it('removal is an explicit confirm step riding pm:removeProjectMember; the panel then follows the invalidation re-read', async () => {
    const harness = renderPanel()
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2))

    // POO-487 P1-1: the DELETE's own answer is legacy-shaped and never
    // adopted — script the re-read's fresh roster (the removed row gone).
    harness.harness.listScript.push({
      contractVersion: 'poo205-contract-r1',
      projectId: SCOPE.projectId,
      members: [member(SCOPE.accountId, '李明', 'owner')],
    })

    fireEvent.click(screen.getAllByTestId('project-members-row-manage')[0]!)
    await screen.findByTestId('project-members-role-menu')
    fireEvent.click(screen.getByTestId('project-members-remove-option'))

    const confirm = await screen.findByTestId('project-members-remove-confirm')
    expect(confirm.textContent).toContain('王芳')

    fireEvent.click(screen.getByTestId('project-members-remove-confirm-action'))
    await waitFor(() => expect(harness.harness.removeCalls).toHaveLength(1))
    expect(harness.harness.removeCalls[0]).toEqual({
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      organizationEnterpriseId: SCOPE.organizationEnterpriseId,
      projectId: SCOPE.projectId,
      targetAccountId: 'owner-1',
    })
    // POO-487 P1-1: exactly ONE extra pm:listProjectMembers rode the removal
    // — the invalidation re-read whose answer replaces the state.
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(1))
    expect(harness.harness.listCalls).toHaveLength(2)
  })

  it('prj_last_owner surfaces as the action error instead of a silent no-op', async () => {
    const harness = renderPanel()
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2))

    fireEvent.click(screen.getAllByTestId('project-members-row-manage')[0]!)
    await screen.findByTestId('project-members-role-menu')
    fireEvent.click(screen.getByTestId('project-members-remove-option'))
    await screen.findByTestId('project-members-remove-confirm')

    harness.harness.removeError = { code: 'prj_last_owner' }
    fireEvent.click(screen.getByTestId('project-members-remove-confirm-action'))

    await waitFor(() => expect(screen.getByTestId('project-members-action-error')).toBeTruthy())
    expect(screen.getByTestId('project-members-action-error').textContent).toContain('最后一位管理员')
    // The member stayed: no re-read was needed and none happened beyond the first.
    expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2)
  })

  it('a prj_forbidden WRITE surfaces the dedicated forbiddenAction copy (C10), not the read-lostAccess face', async () => {
    const harness = renderPanel()
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2))

    fireEvent.click(screen.getAllByTestId('project-members-row-manage')[0]!)
    await screen.findByTestId('project-members-role-menu')
    fireEvent.click(screen.getByTestId('project-members-remove-option'))
    await screen.findByTestId('project-members-remove-confirm')

    harness.harness.removeError = { code: 'prj_forbidden' }
    fireEvent.click(screen.getByTestId('project-members-remove-confirm-action'))

    await waitFor(() => expect(screen.getByTestId('project-members-action-error')).toBeTruthy())
    expect(screen.getByTestId('project-members-action-error').textContent).toContain('成员操作')
    expect(screen.getByTestId('project-members-action-error').textContent).not.toContain('不再有此项目的成员权限')
    // The roster state is untouched by a failed write.
    expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2)
  })

  it('two-tier roles (POL-379/POO-358): a manager gets every non-self row and only manager/member options anywhere', async () => {
    renderPanel({
      viewerRole: 'manager',
      members: [
        member(SCOPE.accountId, '李明', 'manager'),
        member('manager-2', '王芳', 'manager'),
        member('member-1', '张三', 'member'),
      ],
    })
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(3))

    // NO row is affordance-excluded anymore — the owner tier merged into
    // manager, so every OTHER row carries the manage button.
    const manageButtons = screen.getAllByTestId('project-members-row-manage')
    expect(manageButtons).toHaveLength(2)
    expect(manageButtons.map(button => button.getAttribute('data-account-id')).sort()).toEqual(['manager-2', 'member-1'])

    // The role menu offers member/manager only — never owner.
    fireEvent.click(manageButtons[0]!)
    const menu = await screen.findByTestId('project-members-role-menu')
    expect(menu.querySelector('[data-role="owner"]')).toBeNull()
    expect(menu.querySelector('[data-role="manager"]')).toBeTruthy()
    expect(menu.querySelector('[data-role="member"]')).toBeTruthy()

    // The batch role select in the directory shows the same two options.
    fireEvent.click(screen.getByTestId('project-members-invite-action'))
    await waitFor(() => expect(screen.getByTestId('project-colleagues-page')).toBeTruthy())
    const options = Array.from(screen.getByTestId('project-colleagues-role-select').querySelectorAll('option'))
    expect(options.map(option => option.getAttribute('value'))).toEqual(['manager', 'member'])
  })

  it('search really filters the rendered list; the count stays the roster size (C10)', async () => {
    renderPanel({
      rosterQuery: '王芳',
      members: [
        member(SCOPE.accountId, '李明', 'owner'),
        member('owner-1', '王芳', 'member'),
        member('member-1', '张三', 'member'),
      ],
    })
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(1))
    const rows = screen.getAllByTestId('project-members-roster-row')
    expect(rows[0]?.getAttribute('data-account-id')).toBe('owner-1')
    // The header count is the UNFILTERED roster size, not the view size.
    expect(screen.getByTestId('project-members-roster-count').textContent).toContain('3')
  })

  it('the search input keeps raw text: surrounding spaces still match (trim at filter time)', async () => {
    renderPanel({
      rosterQuery: ' 王芳 ',
      members: [
        member(SCOPE.accountId, '李明', 'owner'),
        member('owner-1', '王芳', 'member'),
      ],
    })
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(1))
    expect(screen.getAllByTestId('project-members-roster-row')[0]?.getAttribute('data-account-id')).toBe('owner-1')
    // The raw text survives into the input (the panel never rewrites it).
    const input = screen.getByTestId('project-members-search') as HTMLInputElement
    expect(input.value).toBe(' 王芳 ')
  })

  it('the empty-state branches are distinct and reachable: true-empty vs no-matches', async () => {
    // A genuinely empty roster says so, even with a query typed.
    renderPanel({ rosterQuery: '王芳', members: [] })
    await waitFor(() => expect(screen.getByTestId('project-members-roster-empty')).toBeTruthy())
    expect(screen.getByTestId('project-members-roster-empty').textContent).toContain('还没有其他成员')

    // Rows exist but the query filters them all out → the no-matches copy.
    // (POO-383 U4: the previous branch's EMPTY answer is TTL-fresh in the
    // shared store — reset it so the second panel reads its own roster.)
    cleanup()
    const { resetProjectMembersStoreForTests } = await import('../project-members-store')
    resetProjectMembersStoreForTests()
    const harness = makeHarness({
      members: [member(SCOPE.accountId, '李明', 'owner'), member('owner-1', '王芳', 'member')],
    })
    renderPanel({ harness, rosterQuery: '不存在的人' })
    await waitFor(() => expect(screen.getByTestId('project-members-roster-empty')).toBeTruthy())
    expect(screen.getByTestId('project-members-roster-empty').textContent).toContain('没有匹配的成员')
    expect(screen.queryByTestId('project-members-roster-row')).toBeNull()
  })

  it('a successful mutation notifies the host via onMembersChanged; a failed one stays silent', async () => {
    const onMembersChanged = mock(() => {})
    const harness = renderPanel({ onMembersChanged })
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2))

    fireEvent.click(screen.getAllByTestId('project-members-row-manage')[0]!)
    await screen.findByTestId('project-members-role-menu')
    fireEvent.click(screen.getByTestId('project-members-remove-option'))
    await screen.findByTestId('project-members-remove-confirm')
    fireEvent.click(screen.getByTestId('project-members-remove-confirm-action'))
    await waitFor(() => expect(harness.harness.removeCalls).toHaveLength(1))
    await waitFor(() => expect(onMembersChanged).toHaveBeenCalledTimes(1))

    // A FAILED mutation never notifies the host (nothing changed server-side).
    // (After the removal only the viewer's own row remains — no manage button
    // — so the failing write rides the add path instead.)
    harness.harness.addResponse = Object.assign(new Error('nope'), { code: 'prj_forbidden' })
    fireEvent.click(screen.getByTestId('project-members-invite-action'))
    await waitFor(() => expect(screen.getByTestId('project-colleagues-page')).toBeTruthy())
    // 王芳's removal made her selectable again — pick any first row.
    fireEvent.click(screen.getAllByTestId('project-colleagues-row-toggle')[0]!)
    fireEvent.click(screen.getByTestId('project-colleagues-confirm'))
    await waitFor(() => expect(screen.getByTestId('project-colleagues-compose-error')).toBeTruthy())
    expect(onMembersChanged).toHaveBeenCalledTimes(1)
  })

  it('POO-487 P1-1: removing a member syncs the live header (real roster hook) through the invalidation re-read', async () => {
    // The REAL useCollaborationRoster (the header's projection) mounted next
    // to the panel — both read the SAME shared store answer.
    const harness = makeHarness()
    const { useCollaborationRoster } = await import('../useCollaborationRoster')
    const rosterRecorder: { current: ReturnType<typeof useCollaborationRoster> | null } = { current: null }
    function HostedPanelProbe(): React.ReactElement {
      const roster = useCollaborationRoster(SCOPE)
      rosterRecorder.current = roster
      return createElement(
        ProjectMembersPanel as unknown as (props: Record<string, unknown>) => React.ReactElement,
        {
          open: true,
          mode: 'push',
          scope: SCOPE,
          projectName: '华东区资料库',
          roster: roster,
          onClose: () => {},
          // The production wiring: the panel's onMembersChanged IS reload.
          onMembersChanged: () => rosterRecorder.current?.reload(),
        },
      )
    }
    render(createElement(I18nextProvider, { i18n }, createElement(HostedPanelProbe)) as unknown as React.ReactElement)
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(2))
    // PFR-47 precondition: header + panel shared ONE wire read.
    expect(harness.listCalls).toHaveLength(1)
    expect(rosterRecorder.current?.totalActiveMembers).toBe(2)

    // POO-487 P1-1: the DELETE's answer is legacy-shaped — every list read
    // AFTER the mount now answers the fresh roster (王芳 gone), the way the
    // server would. The invalidation re-read AND the forced onMembersChanged
    // reload must both converge onto it.
    harness.listResponses.splice(0, harness.listResponses.length, {
      contractVersion: 'poo205-contract-r1',
      projectId: SCOPE.projectId,
      members: [member(SCOPE.accountId, '李明', 'owner')],
    })

    // Remove 王芳 (owner-1) through the panel's own confirm flow.
    fireEvent.click(screen.getAllByTestId('project-members-row-manage')[0]!)
    await screen.findByTestId('project-members-role-menu')
    fireEvent.click(screen.getByTestId('project-members-remove-option'))
    await screen.findByTestId('project-members-remove-confirm')
    fireEvent.click(screen.getByTestId('project-members-remove-confirm-action'))
    await waitFor(() => expect(screen.getAllByTestId('project-members-roster-row')).toHaveLength(1))

    // The header followed the RE-READ answer. The invalidation guarantees at
    // least one pm:listProjectMembers re-read (the legacy answer was never
    // adopted); the forced reload either joins that single-flight (2 total)
    // or, if the re-read already landed, rides its own converging read (3).
    expect(harness.removeCalls).toHaveLength(1)
    expect(harness.listCalls.length).toBeGreaterThanOrEqual(2)
    expect(rosterRecorder.current?.totalActiveMembers).toBe(1)
  })
})
