import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'
import type { UsedSkill } from './turn-utils'

/**
 * Same glyph text the skill badges render (UserMessageBubble's
 * SKILL_ICON_TEXT — duplicated as a literal to avoid a cross-file import for
 * one character). Sized like the TurnCard step-row icon slot
 * (`SIZE_CONFIG.iconSize` = `w-3 h-3` literal) so the row's text left edge
 * aligns with the step rows; the color rides the row's
 * `text-muted-foreground`.
 */
const SKILL_ICON_TEXT = '✦'

/**
 * UsedSkillsRow - the「已使用技能 · 名称」line under an assistant turn's steps
 * and above its response (POO-293, SKILLCAT-05 / Q6-A).
 *
 * One row per turn: an icon slot (the skill glyph, aligning with the step
 * rows' icon column), the localized label, then every used skill name joined
 * by a「 · 」separator (the first name gets one too). Names are tappable when
 * the host provides `onOpenSkill`, otherwise plain text. Long names (project
 * skill names cap at 256 chars) wrap INSIDE the card — separators hold their
 * position (`shrink-0`), each「separator + name」wrapper shrinks (`min-w-0`)
 * and names `break-words` — never truncating, never collapsing to「+N」.
 * The container's `gap-2` aligns the label's left edge with the step rows
 * and the decision draft (B3 render-review measurement).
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
        "flex flex-wrap items-center gap-2 w-full pl-2.5 pr-1.5 py-1.5 rounded-[8px] text-[14px] text-muted-foreground select-none",
        className
      )}
    >
      <span aria-hidden="true" className="w-3 h-3 shrink-0 flex items-center justify-center text-[14px] leading-none">{SKILL_ICON_TEXT}</span>
      <span>{t('chat.usedSkills.label')}</span>
      {skills.map((skill, index) => (
        <span
          // A slug can legitimately repeat in pathological data; keep React
          // happy while preserving order.
          key={`${skill.slug}-${index}`}
          // B3 (P2): `min-w-0` lets this wrapper shrink below its content
          // width — without it a name of unbroken characters (project skill
          // names cap at 256 chars) pushes the row past the card edge even
          // though the name itself breaks.
          className="inline-flex items-center min-w-0"
        >
          <span className="px-1 shrink-0" aria-hidden="true">·</span>
          {onOpenSkill ? (
            <button
              type="button"
              data-testid="turn-used-skill"
              className="min-w-0 break-words text-left hover:underline focus:outline-none focus-visible:underline cursor-pointer rounded focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => onOpenSkill(skill)}
            >
              {skill.name}
            </button>
          ) : (
            <span data-testid="turn-used-skill" className="min-w-0 break-words">{skill.name}</span>
          )}
        </span>
      ))}
    </div>
  )
}
