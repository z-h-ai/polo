import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'
import type { UsedSkill } from './turn-utils'

/**
 * UsedSkillsRow - the「已使用技能 · 名称」line under an assistant turn's steps
 * and above its response (POO-293, SKILLCAT-05 / Q6-A).
 *
 * One row per turn: the localized label, then every used skill name joined by
 * a「 · 」separator (the first name gets one too). Names are tappable when the
 * host provides `onOpenSkill`, otherwise plain text. The row wraps naturally —
 * never truncates, never collapses to「+N」.
 *
 * Sizing note: font size, height and horizontal padding intentionally mirror
 * the step toggle row in `TurnCard.tsx` (`SIZE_CONFIG.fontSize`,
 * `pl-2.5 pr-1.5 py-1.5`). The constants are not imported to avoid a runtime
 * import cycle between TurnCard and this row — keep the values in sync.
 */
export interface UsedSkillsRowProps {
  /** Skills used by this turn, already deduped and ordered by the grouping. */
  skills?: UsedSkill[]
  /** Host jump: open the skill's detail. Absent → names render as plain text. */
  onOpenSkill?: (skill: UsedSkill) => void
  /** Additional className for the outer container */
  className?: string
}

export function UsedSkillsRow({ skills, onOpenSkill, className }: UsedSkillsRowProps) {
  const { t } = useTranslation()
  if (!skills || skills.length === 0) return null

  return (
    <div
      data-testid="turn-used-skills"
      data-search-exclude="true"
      className={cn(
        "flex flex-wrap items-center w-full pl-2.5 pr-1.5 py-1.5 rounded-[8px] text-[14px] text-muted-foreground select-none",
        className
      )}
    >
      <span>{t('chat.usedSkills.label')}</span>
      {skills.map((skill, index) => (
        <span
          // A slug can legitimately repeat in pathological data; keep React
          // happy while preserving order.
          key={`${skill.slug}-${index}`}
          className="inline-flex items-center whitespace-nowrap"
        >
          <span className="px-1" aria-hidden="true">·</span>
          {onOpenSkill ? (
            <button
              type="button"
              data-testid="turn-used-skill"
              className="text-left hover:underline focus:outline-none focus-visible:underline cursor-pointer"
              onClick={() => onOpenSkill(skill)}
            >
              {skill.name}
            </button>
          ) : (
            <span data-testid="turn-used-skill">{skill.name}</span>
          )}
        </span>
      ))}
    </div>
  )
}
