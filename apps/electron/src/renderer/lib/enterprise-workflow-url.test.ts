import { describe, expect, it } from 'bun:test'
import { createEnterpriseWorkflowUrl, createCreatorCenterUrl, createNewEnterpriseUrl } from './enterprise-workflow-url'

describe('createEnterpriseWorkflowUrl (POO-119, POO-326 fallback)', () => {
  it('builds the member-management route of the clicked enterprise', () => {
    expect(createEnterpriseWorkflowUrl('https://admin.example.com', 'org-a', 'members'))
      .toBe('https://admin.example.com/enterprise/org-a/members')
  })

  it('encodes the enterprise id into the path segment', () => {
    expect(createEnterpriseWorkflowUrl('https://admin.example.com', 'org/.. id'))
      .toBe('https://admin.example.com/enterprise/org%2F..%20id/members')
  })

  it('always lands on the admin origin root, matching the payment-handoff contract', () => {
    // A sub-path stored on adminUrl must not compose with (or be replaced by)
    // the workflow route — same rule as server-core payment-handoff.ts.
    expect(createEnterpriseWorkflowUrl('https://admin.example.com/console/', 'org-a'))
      .toBe('https://admin.example.com/enterprise/org-a/members')
  })

  it('keeps a crafted-looking enterprise id on the trusted origin', () => {
    const url = new URL(createEnterpriseWorkflowUrl('https://admin.example.com', '../../evil'))
    expect(url.origin).toBe('https://admin.example.com')
    expect(url.pathname).toBe('/enterprise/..%2F..%2Fevil/members')
  })
})

describe('createCreatorCenterUrl (POO-326 U7 fallback)', () => {
  it('resolves the server-advertised creator entry on the trusted origin', () => {
    expect(createCreatorCenterUrl('https://admin.example.com', '/creator-center'))
      .toBe('https://admin.example.com/creator-center')
    expect(createCreatorCenterUrl('https://admin.example.com', '/creator-workbench/login'))
      .toBe('https://admin.example.com/creator-workbench/login')
  })

  it.each([
    ['empty', ''],
    ['protocol-relative', '//evil.example.com/creator-center'],
    ['missing leading slash', 'creator-center'],
    ['query', '/creator-center?x=1'],
    ['fragment', '/creator-center#x'],
    ['backslash', '/creator-center\\evil'],
  ] as const)('refuses %s and lets the caller show the open-failed toast', (_name, entry) => {
    expect(createCreatorCenterUrl('https://admin.example.com', entry)).toBeNull()
  })

  it('drops any sub-path stored on adminUrl', () => {
    expect(createCreatorCenterUrl('https://admin.example.com/console/', '/creator-center'))
      .toBe('https://admin.example.com/creator-center')
  })
})

describe('createNewEnterpriseUrl (POO-326 U7 fallback)', () => {
  it('opens the backend create page on the trusted origin', () => {
    expect(createNewEnterpriseUrl('https://admin.example.com'))
      .toBe('https://admin.example.com/enterprise/create')
    expect(createNewEnterpriseUrl('https://admin.example.com/console/'))
      .toBe('https://admin.example.com/enterprise/create')
  })
})
