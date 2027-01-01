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
 * POO-679 (2026-12-31 用户拍板): the stack is RESIDENT wherever it mounts —
 * it never hides on card hover or keyboard focus. The former
 * `fadeOnGroupHover` prop (the POO-430 Q7-A hover swap: the stack fading
 * out so the same-spot resume button could take over) is RETIRED — the
 * authoritative supersession statement lives in
 * design-demos/polo-home-redesign/confirmation.md (Q7 条目的取代声明).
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
}

export function ProjectMemberAvatarStack({ members, memberCount, sizeClass, badgeClassName, testId }: ProjectMemberAvatarStackProps) {
  const { t } = useTranslation()
  const total = memberCount ?? members.length
  return (
    <AvatarGroup
      data-testid={testId}
      role="group"
      max={4}
      overflowCount={Math.max(0, (memberCount ?? members.length) - Math.min(4, members.length))}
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
            // Q7-A 定案：9.5px/700 字号字重（白字由头像调色板的行内样式
            // 提供——UserAvatar 的 color.fg，不写颜色类）。图片分支不受
            // 影响——textClassName 只落在 initials/回落面上。
            textClassName="text-[9.5px] font-bold"
            alt={memberLabel}
          />
        )
      })}
    </AvatarGroup>
  )
}
