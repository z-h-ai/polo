/**
 * useSelfIdentity (POO-487) — one hook for every surface that shows the
 * signed-in person. Reads ONLY the two shell contexts (AppShellContext +
 * ProductSpaceContext) so isolated component tests keep stubbing contexts
 * exactly as before; absent inputs degrade to the raw user fields.
 *
 * Display chain (settled model, spec r1 §1.2):
 * - enterprise space context: membership name in THAT space → personal name
 *   → masked phone
 * - personal / no space context: personal name → masked phone
 * The account number never participates here (乱码退场) — only the settings
 * account card's small line renders it, read straight off the user record.
 */

import { useMemo } from 'react'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import type { MeProfile } from '@polo-ai/shared/admin/me-profile'
import {
  resolvePersonalDisplayLabel,
  resolveSelfDisplayLabel,
} from '@/lib/identity-display'

export interface SelfIdentity {
  /** Chain-resolved label for the CURRENT surface context (no username). */
  label: string
  /** Personal-context chain (displayName → masked phone). */
  personalLabel: string
  /** Account avatar URL (null → initials block). */
  avatarUrl: string | null
  /** Server-masked phone, when the profile read has one. */
  maskedPhone: string | null
  /** Membership name in the ACTIVE space (enterprise contexts only). */
  spaceName: string | null
  /** The full profile projection, when loaded. */
  profile: MeProfile | null
}

function isMeProfile(value: unknown): value is MeProfile {
  return !!value && typeof value === 'object' && Array.isArray((value as MeProfile).spaces)
}

export function useSelfIdentity(): SelfIdentity {
  const appShell = useOptionalAppShellContext()
  const productSpace = useOptionalProductSpaceContext()

  return useMemo(() => {
    const user = appShell?.currentAdminUser ?? null
    const profile = isMeProfile(appShell?.myProfile) ? appShell!.myProfile! : null
    const activeSpace = productSpace?.activeProductSpace ?? null

    let spaceName: string | null = null
    if (profile && activeSpace && activeSpace.kind === 'enterprise') {
      spaceName = profile.spaces.find(space => space.enterpriseId === activeSpace.enterpriseId)?.name ?? null
    }

    const avatarUrl = profile?.avatarUrl ?? user?.avatarUrl ?? null
    const maskedPhone = profile?.phoneMasked ?? null

    return {
      label: resolveSelfDisplayLabel({ spaceName, displayName: user?.displayName, maskedPhone }),
      personalLabel: resolvePersonalDisplayLabel({ displayName: user?.displayName, maskedPhone }),
      avatarUrl,
      maskedPhone,
      spaceName,
      profile,
    }
  }, [appShell?.currentAdminUser, appShell?.myProfile, productSpace?.activeProductSpace])
}
