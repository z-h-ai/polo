import { useProjectCapabilities, type PcScope } from './useProjectAssets'

/**
 * POO-367 unit 2/3 — the provider-side write gate behind the 保存到项目文件
 * entries: the active project scope's `canShare` capability (PFU-01).
 *
 * POO-358 × POO-367 merge integration: the read rides the SAME shared
 * per-project capability store the files page and the conversation page use
 * (`useProjectCapabilities` — one wire read per (account, workspace, space,
 * project), single-flight, 60s TTL, account-partitioned). Every convergence
 * trigger the files page installs — an unconditional invalidation after a
 * `pc_forbidden` write anywhere on the surface, or the settings-save
 * broadcast — writes through to THIS hook too, so the conversation entries
 * flip (hide/return) together with the file page instead of pinning their own
 * one-shot answer.
 *
 * False while loading or on failure — an entry that can't prove write access
 * hides rather than promises (the store only ever caches a SUCCESSFUL answer,
 * so a non-null capabilities object is already a proven verdict). Re-reads on
 * scope change via the store's key.
 */
export function useProjectShareCapability(scope: PcScope | null): boolean {
  const { capabilities } = useProjectCapabilities({ scope, enabled: true })
  return capabilities?.canShare === true
}
