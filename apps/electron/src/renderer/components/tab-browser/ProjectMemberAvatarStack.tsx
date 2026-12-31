/**
 * ProjectMemberAvatarStack (POO-624, POL-422 r5) — the ONE member avatar
 * stack for the home surfaces. The project work card
 * (ProjectDirectoryPages) and the continue card (HomePage) previously held
 * byte-twin 30-line AvatarGroup blocks; both render through here now.
 *
 * Shape (POO-430 Q7-A 定案对齐): up to `max` (4) circular 22px faces + a
 * CIRCLE "+N" badge the same size as the faces. N counts from the row's
 * `memberCount` when the directory carries it (the preview caps at 8, the
 * count does not), falling back to the preview length — the derivation
 * clamps at 0 so a 1-member project renders one avatar and no badge (拍板:
 * 有 members 即弃旧文字门). An unnamed member (null/empty/whitespace
 * displayName) falls back to the shared 未命名成员 label, and every face
 * colors by the account's userId hash (IDNC-08 — the same account paints
 * the same color on every surface, regardless of the label a given card
 * carries). Initials render 9.5px/700 white like the design's `.ph-av`;
 * members WITH a picture still take the UserAvatar image branch.
 *
 * `fadeOnGroupHover` (Q7-A hover swap): when true the whole stack fades out
 * while its card is hovered (`group-hover:opacity-0`, 150ms) — the resume
 * button occupies the same spot (ProjectDirectoryPages work card). The
 * continue card does NOT pass it: its button is always visible and never
 * fights the stack for space.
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
  /** Tailwind size class for every face, e.g. "size-[22px]" (Q7-A: 22px). */
  sizeClass: string
  /** The "+N" badge classes — the SAME fixed circle as the faces
   * (`size-[22px]`, never a `min-w-*` capsule) per the Q7-A 定案. */
  badgeClassName: string
  /** The harness-visible testid (home-project-members / home-continue-members). */
  testId: string
  /** POO-430 Q7-A: fade the whole stack out while the card (the `group`)
   * is hovered — the resume button takes the same spot. Work cards pass it;
   * the continue card's button is always visible, so it does not. */
  fadeOnGroupHover?: boolean
}

export function ProjectMemberAvatarStack({ members, memberCount, sizeClass, badgeClassName, testId, fadeOnGroupHover }: ProjectMemberAvatarStackProps) {
  const { t } = useTranslation()
  const total = memberCount ?? members.length
  return (
    <AvatarGroup
      data-testid={testId}
      role="group"
      max={4}
      overflowCount={Math.max(0, (memberCount ?? members.length) - Math.min(4, members.length))}
      aria-label={t('home.projects.memberCount', { count: total })}
      className={`shrink-0${fadeOnGroupHover ? ' transition-opacity duration-150 group-hover:opacity-0' : ''}`}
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
            // Q7-A 定案：9.5px/700 白字（图片分支不受影响——textClassName
            // 只落在 initials/回落面上）。
            textClassName="text-[9.5px] font-bold text-white"
            alt={memberLabel}
          />
        )
      })}
    </AvatarGroup>
  )
}
