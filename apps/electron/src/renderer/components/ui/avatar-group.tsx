/**
 * AvatarGroup - Display overlapping avatars with overflow indicator
 *
 * Shows up to `max` avatars with slight overlap, plus a "+N" badge for overflow.
 * POO-624 (POO-430 Q7-A 定案): the faces overlap by -6px and each carries a
 * 2px surface ring drawn INSIDE its edge (an absolutely-positioned overlay —
 * layout stays at the face's own size, matching the design's border-box
 * `.ph-av`); the badge is a CIRCLE the same size as the faces (`--ph-fg-10`
 * background / `--ph-fg-70` text → the `foreground-10`/`foreground-70`
 * tokens), not a capsule.
 */

import * as React from 'react'
import { cn } from '@/lib/utils'

interface AvatarGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode
  max?: number  // Max avatars to show before "+N" indicator
  className?: string
  /** POO-624: an explicit overflow total — when present the badge reads
   * `+overflowCount`, overriding the children−max derivation (a caller counts
   * from `memberCount`, which can exceed the preview it renders). Absent →
   * the legacy derivation. */
  overflowCount?: number
  /** POO-624: extra classes for the "+N" badge — merged AFTER the defaults
   * (`size-[22px] text-[9.5px] font-bold`), so a caller override wins via
   * tailwind-merge. */
  badgeClassName?: string
}

export function AvatarGroup({ children, max = 3, className, overflowCount, badgeClassName, ...rest }: AvatarGroupProps) {
  const childArray = React.Children.toArray(children)
  const shown = childArray.slice(0, max)
  const overflow = overflowCount ?? childArray.length - max

  return (
    <div className={cn("flex -space-x-[6px]", className)} {...rest}>
      {shown.map((child, i) => (
        <div key={i} className="relative rounded-full">
          {child}
          {/* The separator ring rides INSIDE the face's edge (inset overlay,
          like the design's 2px border-box ring) so the face keeps its own
          size and the ring never grows the stack. */}
          <span aria-hidden="true" className="pointer-events-none absolute inset-0 rounded-full border-2 border-surface" />
        </div>
      ))}
      {overflow > 0 && (
        // `relative` puts the badge in the SAME painting tier as the face
        // wrappers (each `relative` too) — as a later sibling it then paints
        // ON TOP of the last face and its ring, exactly the design's
        // non-positioned .ph-av.is-more stacking; without it the 4th face
        // covers the badge's left edge.
        <div className={cn("relative flex items-center justify-center size-[22px] rounded-full border-2 border-surface bg-foreground-10 text-[9.5px] font-bold text-foreground-70", badgeClassName)}>
          +{overflow}
        </div>
      )}
    </div>
  )
}
