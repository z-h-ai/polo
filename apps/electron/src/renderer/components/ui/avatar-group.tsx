/**
 * AvatarGroup - Display overlapping avatars with overflow indicator
 *
 * Shows up to `max` avatars with slight overlap, plus a "+N" badge for overflow.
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
   * the legacy derivation, byte-identical behavior. */
  overflowCount?: number
  /** POO-624: extra classes for the "+N" badge — merged AFTER the defaults
   * (`h-4 w-4 text-[14px]`), so `size-[20px] text-[11px]` wins via
   * tailwind-merge and the badge matches the avatars it sits with. */
  badgeClassName?: string
}

export function AvatarGroup({ children, max = 3, className, overflowCount, badgeClassName, ...rest }: AvatarGroupProps) {
  const childArray = React.Children.toArray(children)
  const shown = childArray.slice(0, max)
  const overflow = overflowCount ?? childArray.length - max

  return (
    <div className={cn("flex -space-x-1.5", className)} {...rest}>
      {shown.map((child, i) => (
        <div key={i} className="ring-1 ring-background rounded-full">
          {child}
        </div>
      ))}
      {overflow > 0 && (
        <div className={cn("flex items-center justify-center h-4 w-4 rounded-full bg-muted text-[14px] font-medium text-muted-foreground ring-1 ring-background", badgeClassName)}>
          +{overflow}
        </div>
      )}
    </div>
  )
}
