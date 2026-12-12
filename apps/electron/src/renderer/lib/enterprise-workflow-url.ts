/**
 * Enterprise console system-browser URLs (POO-119 + POO-326 U7).
 *
 * The FALLBACK addresses used when an entry cannot ride the embedded console
 * tab (WebUI, shell without the tab flow, or a target without the embedded
 * capability). Built from the trusted admin origin returned by
 * `adminGetStatus` (never a renderer-provided host).
 *
 * POO-326 U7: the creator-center fallback uses the SERVER-advertised
 * `creator.entry` (an in-site path validated by the caller), and the
 * create-enterprise fallback is the backend's own create page. The old
 * `/organization-apps` publishing route is gone — the creator center entry
 * no longer opens the organization app console. POO-326 建议7: the members
 * builder drops the never-read `_workflow` parameter.
 */

export function createEnterpriseMembersUrl(
  adminUrl: string,
  enterpriseId: string,
): string {
  // Same contract as the payment handoff (server-core payment-handoff.ts):
  // console pages live at the origin root of the trusted admin URL — a path
  // stored on adminUrl must neither leak into nor ambiguously combine with
  // the workflow route.
  const origin = new URL(adminUrl).origin
  return new URL(`/enterprise/${encodeURIComponent(enterpriseId)}/members`, origin).toString()
}

/**
 * The creator-center fallback address: the server-advertised `creator.entry`
 * on the trusted origin. Returns null for anything that is not a single-`/`
 * in-site path (the caller shows the open-failed toast instead of guessing).
 */
export function createCreatorCenterUrl(adminUrl: string, creatorEntry: string): string | null {
  if (!creatorEntry.startsWith('/') || creatorEntry.startsWith('//')) return null
  if (creatorEntry.includes('?') || creatorEntry.includes('#') || creatorEntry.includes('\\')) return null
  const origin = new URL(adminUrl).origin
  return new URL(creatorEntry, origin).toString()
}

/**
 * The create-enterprise fallback address: the backend's own public create
 * page (POO-326 rule 06; phone verification rides the same page in-tab).
 */
export function createNewEnterpriseUrl(adminUrl: string): string {
  const origin = new URL(adminUrl).origin
  return new URL('/enterprise/create', origin).toString()
}
