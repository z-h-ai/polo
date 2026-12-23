import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import type { ListProjectMembersResponse } from '@polo-ai/shared/protocol'

/**
 * POO-205 collaboration-roster hook, POO-383 U4 edition. Proven against a
 * mocked electronAPI transport:
 *
 * - the committed-organization PROJECT scope auto-loads the safe roster;
 *   the viewer role is derived from the list's OWN row (isSelf) and the
 *   count is the server snapshot's length — never a fabricated 0;
 * - PFR-47: TWO mounted readers (the header roster + the panel's
 *   useProjectMembers) share ONE `pm:listProjectMembers` wire call through
 *   the shared store;
 * - PFR-48: the write-through path — a fresh store snapshot (as a member
 *   command's response lands) needs ZERO new wire reads for the header to
 *   follow;
 * - search is CLIENT-side (the wire takes no `q`): the full snapshot keeps
 *   its unfiltered total while `members` narrows;
 * - a forbidden read is a real authority loss: data clears, count/role fall
 *   back to unknown — never a stale roster behind the error; a SECOND reader
 *   mounted into the failure sees the SAME error face;
 * - retry after a failure fires exactly ONE new wire request;
 * - a scope change mid-flight clears everything and DISCARDS the late
 *   response of the previous scope.
 */

GlobalRegistrator.register()

const { act, cleanup, render } = await import('@testing-library/react')
const { useCollaborationRoster } = await import('../useCollaborationRoster')
const { useProjectMembers } = await import('../useProjectMembers')
const { resetProjectMembersStoreForTests, writeProjectMembersSnapshot } = await import('../project-members-store')
const { resetProjectSigninStateForTests } = await import('../project-signin-state')

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  // The store is module-level BY DESIGN (the shared answer survives remounts);
  // per-file isolation resets it between cases.
  resetProjectMembersStoreForTests()
  resetProjectSigninStateForTests()
})

type RosterRecorder = { current: ReturnType<typeof useCollaborationRoster> | null }
type MembersRecorder = { current: ReturnType<typeof useProjectMembers> | null }

const SCOPE = {
  accountId: 'account-a',
  productSpaceId: 'space-org',
  organizationEnterpriseId: 'ent-org',
  projectId: 'pj-1',
}

function member(accountId: string, name: string, role: 'owner' | 'manager' | 'member') {
  return { accountId, displayName: name, role, createdAt: '2026-11-08T00:00:00.000Z', avatarUrl: null }
}

function rosterResponse(overrides: Partial<ListProjectMembersResponse> = {}): ListProjectMembersResponse {
  return {
    contractVersion: 'poo205-contract-r1',
    projectId: SCOPE.projectId,
    members: [
      member('22222222-2222-4222-8222-222222222222', '王芳', 'owner'),
      // The acting account's OWN row — the viewer-role authority.
      member('account-a', '李明', 'member'),
    ],
    ...overrides,
  }
}

interface Harness {
  calls: Array<Record<string, unknown>>
  respond: (input: Record<string, unknown>) => Promise<ListProjectMembersResponse>
}

function makeHarness(implementation?: (harness: Harness, input: Record<string, unknown>) => Promise<ListProjectMembersResponse>): Harness {
  const harness: Harness = { calls: [], respond: async () => rosterResponse() }
  harness.respond = async (input: Record<string, unknown>) => {
    if (implementation) return implementation(harness, input)
    return rosterResponse()
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pmListProjectMembers: async (input: Record<string, unknown>) => {
        harness.calls.push(input)
        return harness.respond(input)
      },
    },
  })
  return harness
}

function RosterProbe({ scope, recorder }: { scope: typeof SCOPE | null; recorder: RosterRecorder }) {
  recorder.current = useCollaborationRoster(scope)
  return null
}

function MembersProbe({ scope, recorder }: { scope: typeof SCOPE | null; recorder: MembersRecorder }) {
  recorder.current = useProjectMembers(scope)
  return null
}

function BothProbes({ scope, roster, members }: { scope: typeof SCOPE | null; roster: RosterRecorder; members: MembersRecorder }) {
  RosterProbe({ scope, recorder: roster })
  MembersProbe({ scope, recorder: members })
  return null
}

/** Mounts BOTH readers of the shared store (header projection + panel list). */
async function mountBoth(scope: typeof SCOPE | null, roster: RosterRecorder, members: MembersRecorder) {
  const view = render(createElement(BothProbes, { scope, roster, members }))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return view
}

async function mountWith(scope: typeof SCOPE | null, recorder: RosterRecorder) {
  const view = render(createElement(RosterProbe, { scope, recorder }))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return view
}

describe('useCollaborationRoster (POO-205 Q10, POO-383 U4 shared store)', () => {
  it('auto-loads the project roster; the viewer role derives from the own row and the count is the server snapshot', async () => {
    const harness = makeHarness()
    const recorder: RosterRecorder = { current: null }
    await mountWith(SCOPE, recorder)

    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0]).toMatchObject({
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      organizationEnterpriseId: SCOPE.organizationEnterpriseId,
      projectId: SCOPE.projectId,
    })
    expect(recorder.current?.viewerRole).toBe('member')
    expect(recorder.current?.totalActiveMembers).toBe(2)
    expect(recorder.current?.members).toHaveLength(2)
    expect(recorder.current?.members[1]?.isSelf).toBe(true)
    expect(recorder.current?.members[0]?.isSelf).toBe(false)
    expect(recorder.current?.errorKey).toBeNull()
    // The wire takes no pagination on this channel.
    expect(recorder.current?.nextCursor).toBeNull()
  })

  it('PFR-47: the header roster and the panel list mounted TOGETHER cost ONE wire call', async () => {
    const harness = makeHarness()
    const roster: RosterRecorder = { current: null }
    const members: MembersRecorder = { current: null }
    await mountBoth(SCOPE, roster, members)

    // Single flight: exactly one pm:listProjectMembers for both readers.
    expect(harness.calls).toHaveLength(1)
    // Both faces read the SAME answer.
    expect(roster.current?.totalActiveMembers).toBe(2)
    expect(members.current?.members).toHaveLength(2)
    expect(members.current?.viewerRole).toBe('member')
    expect(roster.current?.viewerRole).toBe('member')
    expect(members.current?.errorKey).toBeNull()
    expect(roster.current?.errorKey).toBeNull()
  })

  it('PFR-48: a write-through (the panel mutation response) updates the header with ZERO new requests', async () => {
    const harness = makeHarness()
    const roster: RosterRecorder = { current: null }
    const members: MembersRecorder = { current: null }
    await mountBoth(SCOPE, roster, members)
    expect(harness.calls).toHaveLength(1)

    // Simulate the panel's removeMember success path: the command response IS
    // the fresh roster, written through to the store.
    await act(async () => {
      writeProjectMembersSnapshot(SCOPE, [rosterResponse().members[0]!])
    })

    // The header count follows with NO new pm:listProjectMembers call.
    expect(harness.calls).toHaveLength(1)
    expect(roster.current?.totalActiveMembers).toBe(1)
    expect(members.current?.members).toHaveLength(1)
    // …and the hook's own reload adopts the fresh snapshot (still 0 reads).
    await act(async () => { roster.current?.reload() })
    expect(harness.calls).toHaveLength(1)
    expect(roster.current?.totalActiveMembers).toBe(1)
  })

  it('a missing own row degrades the viewer role to null — never a guessed authority', async () => {
    makeHarness(async () => rosterResponse({
      members: [member('22222222-2222-4222-8222-222222222222', '王芳', 'owner')],
    }))
    const recorder: RosterRecorder = { current: null }
    await mountWith(SCOPE, recorder)

    expect(recorder.current?.viewerRole).toBeNull()
    expect(recorder.current?.totalActiveMembers).toBe(1)
  })

  it('search is CLIENT-side: the filtered view narrows while the total keeps the unfiltered snapshot', async () => {
    const harness = makeHarness(async () => rosterResponse({
      members: [
        member('22222222-2222-4222-8222-222222222222', '王芳', 'owner'),
        member('55555555-5555-4555-8555-555555555555', '李明', 'member'),
        member('66666666-6666-4666-8666-666666666666', '赵六', 'manager'),
      ],
    }))
    const recorder: RosterRecorder = { current: null }
    await mountWith(SCOPE, recorder)
    expect(harness.calls).toHaveLength(1)

    await act(async () => { recorder.current?.search('  芳  ') })

    // NO second wire call — the filter is local.
    expect(harness.calls).toHaveLength(1)
    expect(recorder.current?.members).toHaveLength(1)
    expect(recorder.current?.members[0]?.displayName).toBe('王芳')
    // C10: the raw text is stored verbatim (trim happens at MATCH time, never
    // on the stored query — the input shows what the user typed).
    expect(recorder.current?.query).toBe('  芳  ')
    // The unfiltered total survives the search (never a fabricated count).
    expect(recorder.current?.totalActiveMembers).toBe(3)

    await act(async () => { recorder.current?.search('不存在') })
    expect(recorder.current?.members).toHaveLength(0)
    expect(recorder.current?.totalActiveMembers).toBe(3)

    await act(async () => { recorder.current?.search('') })
    expect(recorder.current?.members).toHaveLength(3)
  })

  it('treats a forbidden read as authority loss: data clears, count/role fall back to unknown', async () => {
    makeHarness(async () => {
      throw Object.assign(new Error('forbidden'), { code: 'prj_forbidden' })
    })
    const recorder: RosterRecorder = { current: null }
    await mountWith(SCOPE, recorder)

    expect(recorder.current?.errorKey).toBe('projectMembers.error.forbidden')
    expect(recorder.current?.totalActiveMembers).toBeNull()
    expect(recorder.current?.viewerRole).toBeNull()
    expect(recorder.current?.members).toHaveLength(0)
  })

  it('a failure is visible to BOTH faces and retry fires exactly ONE new request', async () => {
    let failing = true
    const harness = makeHarness(async () => {
      if (failing) throw Object.assign(new Error('boom'), { code: 'pm_network_unreachable' })
      return rosterResponse()
    })
    const roster: RosterRecorder = { current: null }
    const members: MembersRecorder = { current: null }
    await mountBoth(SCOPE, roster, members)

    // The first wire call failed — both faces show the SAME error, the data
    // cleared (failures are never cached as the answer).
    expect(harness.calls).toHaveLength(1)
    expect(roster.current?.errorKey).toBe('projectMembers.failure.offline.message')
    expect(members.current?.errorKey).toBe('projectMembers.failure.offline.message')
    expect(roster.current?.totalActiveMembers).toBeNull()
    expect(members.current?.members).toHaveLength(0)

    // A reader mounting into a settled failure starts a FRESH attempt
    // (failures are never cached as the answer). While it is still failing,
    // every face shows the SAME error and the count stays unknown.
    const roster2: RosterRecorder = { current: null }
    await mountWith(SCOPE, roster2)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(harness.calls).toHaveLength(2)
    expect(roster2.current?.errorKey).toBe('projectMembers.failure.offline.message')
    expect(roster.current?.totalActiveMembers).toBeNull()

    // The recovery read succeeds and writes through to EVERY subscriber —
    // the retry was a single flight, so exactly one new request serves all.
    failing = false
    await act(async () => { roster.current?.retry() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(harness.calls).toHaveLength(3)
    expect(roster.current?.errorKey).toBeNull()
    expect(roster.current?.totalActiveMembers).toBe(2)
    expect(members.current?.errorKey).toBeNull()
    expect(members.current?.members).toHaveLength(2)
    expect(roster2.current?.totalActiveMembers).toBe(2)
  })

  it('clears on scope change and DISCARDS the late response of the previous scope', async () => {
    const gates: Array<(response: ListProjectMembersResponse) => void> = []
    const harness = makeHarness(async () => new Promise<ListProjectMembersResponse>(resolve => { gates.push(resolve) }))
    const recorder: RosterRecorder = { current: null }
    const view = await mountWith(SCOPE, recorder)
    expect(recorder.current?.loading).toBe(true)

    const otherScope = { ...SCOPE, accountId: 'account-b' }
    await act(async () => { view.rerender(createElement(RosterProbe, { scope: otherScope, recorder })) })
    expect(recorder.current?.members).toHaveLength(0)
    expect(recorder.current?.totalActiveMembers).toBeNull()
    expect(harness.calls).toHaveLength(2)

    await act(async () => {
      gates[0]!(rosterResponse({
        members: [member('99999999-9999-4999-8999-999999999999', '迟到者', 'member')],
      }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    // The late roster of the PREVIOUS account was discarded, not published.
    expect(recorder.current?.members).toHaveLength(0)
    expect(recorder.current?.totalActiveMembers).toBeNull()
    expect(recorder.current?.loading).toBe(true)
    expect(recorder.current?.scopeKey).toContain('account-b')
  })

  it('POO-383 review F7: an in-flight read that lands after a write-through is discarded', async () => {
    const gates: Array<(response: ListProjectMembersResponse) => void> = []
    const harness = makeHarness(async () => new Promise<ListProjectMembersResponse>(resolve => { gates.push(resolve) }))
    const recorder: RosterRecorder = { current: null }
    await mountWith(SCOPE, recorder)
    expect(recorder.current?.loading).toBe(true)
    expect(harness.calls).toHaveLength(1)

    // The mutation's response IS the freshest roster: written through with a
    // generation bump — the read that started BEFORE the command must never
    // publish its pre-command wire page over the fresh answer (PFR-48).
    await act(async () => {
      writeProjectMembersSnapshot(SCOPE, [
        member('88888888-8888-4888-8888-888888888888', '写穿者', 'manager'),
      ])
    })
    expect(recorder.current?.members[0]?.displayName).toBe('写穿者')
    expect(recorder.current?.totalActiveMembers).toBe(1)

    await act(async () => {
      gates[0]!(rosterResponse({
        members: [member('77777777-7777-4777-7777-777777777777', '陈旧读', 'member')],
      }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    // The stale pre-write read landed and was dropped at its generation
    // check: the write-through's roster stays on screen, no re-read fired.
    expect(recorder.current?.members[0]?.displayName).toBe('写穿者')
    expect(recorder.current?.totalActiveMembers).toBe(1)
    expect(harness.calls).toHaveLength(1)
  })

  it('POO-421 B2 regression: whitespace-only queries surface verbatim and rebuild the returned roster', async () => {
    makeHarness()
    const recorder: RosterRecorder = { current: null }
    await mountWith(SCOPE, recorder)
    expect(recorder.current?.query).toBe('')

    // (a) A single leading space from an empty query must reach the returned
    // query VERBATIM (C10) — the panel's search box is a controlled input on
    // `roster.query`, so a stale '' would swallow the keystroke. The
    // whitespace-only query still changes state, so the memoized roster
    // object must be rebuilt (a NEW identity proves the memo re-ran).
    const rosterBefore = recorder.current
    await act(async () => { recorder.current?.search(' ') })
    expect(recorder.current?.query).toBe(' ')
    expect(recorder.current).not.toBe(rosterBefore)

    // (b) Deleting back to empty clears the box — no stuck space.
    await act(async () => { recorder.current?.search('') })
    expect(recorder.current?.query).toBe('')

    // (c) One more whitespace-only step widens the query verbatim.
    await act(async () => { recorder.current?.search('  ') })
    expect(recorder.current?.query).toBe('  ')
  })
})
