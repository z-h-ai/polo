/**
 * UserAvatar (POO-487) — the ONE avatar component for people.
 *
 * With `avatarUrl` the image renders; without it the initials block shows,
 * colored by FNV-1a(displayName)%8 over the token-derived palette — the same
 * person is the same color on every surface (IDNC-08). Built on the existing
 * CrossfadeAvatar primitive; shapes: circle (default) or rounded square
 * (roster rows keep their established look).
 */

import { CrossfadeAvatar } from '@/components/ui/avatar'
import { UserRound } from 'lucide-react'
import {
  avatarColorIndex,
  avatarColorStyle,
  initialOf,
} from '@/lib/identity-display'
import { useAvatarImageSrc } from '@/lib/avatar-image'
import { cn } from '@/lib/utils'

export type UserAvatarShape = 'circle' | 'square'

export interface UserAvatarProps {
  /** Display label the initials/hash derive from (already chain-resolved). */
  name: string | null | undefined
  /** Account avatar PATH-style URL; absent/null/failed-load → initials block.
   * The bytes resolve through the session bearer (avatar-image.ts) — the raw
   * string is never a directly <img>-able URL. */
  avatarUrl?: string | null
  /** Tailwind size class, e.g. "size-[28px]" or "size-[56px]". */
  className?: string
  shape?: UserAvatarShape
  /** Font size class for the initial glyph. */
  textClassName?: string
  alt?: string
  /** POO-487 model adjudication: the account's stable userId — the color
   * hash keys on IT first (same account = same color everywhere), falling
   * back to the name hash only when absent. */
  userId?: string | null
}

export function UserAvatar({
  name,
  avatarUrl,
  className,
  shape = 'circle',
  textClassName,
  alt,
  userId,
}: UserAvatarProps) {
  const initial = initialOf(name)
  const colorIndex = avatarColorIndex(name, undefined, userId)
  const color = avatarColorStyle(colorIndex)
  const rounded = shape === 'circle' ? 'rounded-full' : 'rounded-md'
  // POO-487 (协调点): the path-style URL resolves to a local object URL
  // through the bearer-authenticated wrapper; until it lands (or forever on
  // failure) the initials block shows.
  const resolvedSrc = useAvatarImageSrc(avatarUrl)

  return (
    // The testid wrapper is display:contents — sizing/shape stay on the
    // avatar element itself. data-avatar-color exposes the STABLE palette
    // index (IDNC-08) — the color-mix values themselves do not survive
    // happy-dom's CSSOM in tests.
    <span data-testid="user-avatar" className="contents" data-avatar-color={String(colorIndex)}>
    <CrossfadeAvatar
      src={resolvedSrc}
      alt={alt ?? name ?? ''}
      className={cn('overflow-hidden', rounded, className)}
      fallback={
        initial
          ? (
              <span
                aria-hidden="true"
                className={cn('grid h-full w-full place-items-center font-semibold', rounded, textClassName)}
                style={{ backgroundColor: color.bg, color: color.fg }}
              >
                {initial}
              </span>
            )
          : (
              <span
                aria-hidden="true"
                className={cn('grid h-full w-full place-items-center', rounded)}
                style={{ backgroundColor: color.bg, color: color.fg }}
              >
                <UserRound className="size-[62%]" strokeWidth={1.7} />
              </span>
            )
      }
    />
    </span>
  )
}
