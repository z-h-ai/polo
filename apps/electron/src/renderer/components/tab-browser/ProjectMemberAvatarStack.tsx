/**
 * ProjectMemberAvatarStack (POO-624, POL-422 r5) — the ONE member avatar
 * stack for the home surfaces. The project work card
 * (ProjectDirectoryPages) and the continue card (HomePage) previously held
 * byte-twin 30-line AvatarGroup blocks; both render through here now.
 *
 * Shape: up to `max` (3) circular faces + a capsule "+N" badge. N counts
 * from the row's `memberCount` when the directory carries it (the preview
 * caps at 8, the count does not), falling back to the preview length — the
 * derivation clamps at 0 so a 1-member project renders one avatar and no
 * badge (拍板: 有 members 即弃旧文字门). An unnamed member (null/empty/
 * whitespace displayName) falls back to the shared 未命名成员 label, and
 * every face colors by the account's userId hash (IDNC-08 — the same
 * account paints the same color on every surface, regardless of the label
 * a given card carries).
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { AvatarGroup } from '@/components/ui/avatar-group'
import { UserAvatar } from '@/components/identity/UserAvatar'
import type { ProjectDirectoryMember } from '@/lib/project-directory'

export interface ProjectMemberAvatarStackProps {
  /** The r5 members preview rows (already wire-validated by the page). */
  members: ProjectDirectoryMember[]
  /** The row's memberCount when the directory carries it — the badge and
   * the accessible name count from it, falling back to the preview length. */
  memberCount?: number
  /** Tailwind size class for every face, e.g. "size-[20px]". */
  sizeClass: string
  /** The "+N" badge classes — the same HEIGHT as `sizeClass` but a capsule
   * width (`min-w-*` + `px-*`, never a fixed `w-*`) so a +N ≥ 10 badge grows
   * instead of clipping. */
  badgeClassName: string
  /** The harness-visible testid (home-project-members / home-continue-members). */
  testId: string
}

export function ProjectMemberAvatarStack({ members, memberCount, sizeClass, badgeClassName, testId }: ProjectMemberAvatarStackProps) {
  const { t } = useTranslation()
  const total = memberCount ?? members.length
  return (
    <AvatarGroup
      data-testid={testId}
      role="group"
      max={3}
      overflowCount={Math.max(0, total - Math.min(3, members.length))}
      aria-label={t('home.projects.memberCount', { count: total })}
      className="shrink-0"
      badgeClassName={badgeClassName}
    >
      {members.map(member => {
        // 空串/纯空白名也回落（?? 只兜 null）——initials 需要一个非空名字。
        const memberLabel = member.displayName?.trim() || t('projectMembers.roster.unnamed')
        return (
          <UserAvatar
            key={member.accountId}
            name={memberLabel}
            avatarUrl={member.avatarUrl}
            userId={member.accountId}
            // 圆形（组件默认）——AvatarGroup 的分隔环与徽标都是 rounded-full，
            // 方形面在重叠区失去分隔；圆形堆叠是通行形态。
            className={`${sizeClass} shrink-0`}
            textClassName="text-[11px] font-semibold"
            alt={memberLabel}
          />
        )
      })}
    </AvatarGroup>
  )
}
