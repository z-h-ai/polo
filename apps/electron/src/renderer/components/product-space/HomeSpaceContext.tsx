import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, Circle } from 'lucide-react'
import type { CreatorCircleRelation } from '@/hooks/useAppCatalog'

/**
 * POO-196 R3 UB5 (U14): the display category of the committed space, carried
 * VERBATIM from the verified R3 summary type (`enterpriseKind`) by the
 * consumer — never guessed from the name. The committed ProductSpace may
 * itself be a project, so the identity bar must not misname a project as the
 * organization (or silently strip “项目空间” out of a user-chosen name).
 * A summary the client cannot classify renders the neutral「当前空间」face.
 */
export type HomeSpaceCategory = 'organization' | 'project' | 'personal' | 'unknown'

interface HomeSpaceContextProps {
  /** Currently committed ProductSpace name (context title). */
  spaceName: string
  /** personal spaces carry the CreatorCircle relation entry; enterprise never. */
  spaceKind: 'personal' | 'enterprise' | null
  /**
   * U14: the authoritative display category of `spaceName` (from the R3
   * negotiated summary; personal spaces derive from the space kind itself).
   * Absent → the neutral「当前空间」title — never a wrong commitment.
   */
  spaceCategory?: HomeSpaceCategory
  /** CreatorCircle relations visible in the active space's Catalog (REQ-022). */
  creatorCircles: CreatorCircleRelation[]
  /**
   * Stable ProductSpace identity (account+space context key). A change —
   * including a flip to enterprise or empty relations — resets the mounted
   * view back to `context`, so the circles relation view can never linger
   * across a space transition.
   */
  spaceKey?: string
}

/**
 * POO-41 frozen home context block (§4.3): the current ProductSpace title
 * with a "我的圈子" relation entry for personal spaces. CreatorCircle lives
 * ONLY here — never inside the ProductSpace switcher. The entry is
 * data-driven: it renders only for a personal space with at least one
 * visible creator_circle relation, and opens the in-place circles relation
 * view (no top-level route).
 */
export function HomeSpaceContext({
  spaceName,
  spaceKind,
  spaceCategory = 'unknown',
  creatorCircles,
  spaceKey,
}: HomeSpaceContextProps) {
  const { t } = useTranslation()
  const [view, setView] = useState<'context' | 'circles'>('context')
  const showCirclesEntry = spaceKind === 'personal' && creatorCircles.length > 0
  // U14: the title row names the space ACCORDING TO ITS AUTHORITATIVE TYPE —
  // organization / project / personal / (unknown → neutral). The real
  // committed name rides {{name}} untouched.
  const categoryTitleKey = spaceCategory === 'organization'
    ? 'homeSpace.context.currentOrganization'
    : spaceCategory === 'project'
      ? 'homeSpace.context.currentProject'
      : spaceCategory === 'personal'
        ? 'homeSpace.context.currentPersonal'
        : 'homeSpace.context.currentSpace'

  // Fail-closed transitions: a ProductSpace identity change or a lost guard
  // (non-personal / relations emptied) always collapses back to the context
  // view — the circles relation view never lingers across a transition.
  useEffect(() => {
    setView('context')
  }, [spaceKey])
  useEffect(() => {
    if (spaceKind !== 'personal' || creatorCircles.length === 0) {
      setView('context')
    }
  }, [spaceKind, creatorCircles])

  return (
    <section
      aria-label={t('homeSpace.context.ariaLabel')}
      data-testid="home-space-context"
      className="mb-[16px] rounded-[17px] border border-foreground/10 px-[16px] py-[8px]"
    >
      {/* Fail-closed render predicate: the circles branch requires BOTH the
          persisted view state AND the live guard (personal + non-empty
          relations). The effects below only normalize state after render —
          this predicate guarantees an invalid branch can never render, not
          even for the first frame after an identity change or guard loss. */}
      {view === 'circles' && showCirclesEntry ? (
        <div data-testid="product-space-relation-my-circles-view">
          <div className="flex items-center justify-between gap-[12px]">
            <div>
              <h2 className="text-base font-semibold">
                {t('homeSpace.context.myCircles')}
              </h2>
              <p className="mt-[3px] text-[14px] text-muted-foreground">
                {t('homeSpace.context.circlesSubtitle', {
                  count: creatorCircles.length,
                })}
              </p>
            </div>
            <button
              type="button"
              data-testid="product-space-relation-my-circles-back"
              className="rounded-lg px-[10px] py-[6px] text-[14px] text-muted-foreground hover:bg-foreground/4"
              onClick={() => { setView('context') }}
            >
              {t('homeSpace.context.back')}
            </button>
          </div>
          <ul className="mt-[12px] flex flex-col gap-[6px]">
            {creatorCircles.map(circle => (
              <li
                key={circle.circleId}
                data-testid="product-space-relation-my-circles-item"
                className="flex items-center justify-between gap-[12px] rounded-lg border border-border/40 px-[12px] py-[8px] text-[14px]"
              >
                <span className="truncate font-medium">{circle.name}</span>
                <span className="text-xs text-muted-foreground">
                  {t('homeSpace.context.circleRelation')}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div>
          {/* U14 compact default state: name (13px semibold) and description
              (12px secondary) share ONE horizontal baseline row; a long name
              wraps (min-w-0 + flex-wrap) and never clips or covers the
              circles entry below. */}
          <div className="flex flex-wrap items-baseline gap-x-[10px] gap-y-[2px]">
            <h2
              data-testid="home-space-context-title"
              className="m-0 min-w-0 text-[13px] font-semibold leading-[1.5]"
            >
              {t(categoryTitleKey, { name: spaceName })}
            </h2>
            <p className="m-0 min-w-0 text-[12px] leading-[1.5] text-muted-foreground">
              {spaceKind === 'enterprise'
                ? t('homeSpace.context.enterpriseDescription')
                : t('homeSpace.context.personalDescription')}
            </p>
          </div>
          {showCirclesEntry && (
            <button
              type="button"
              data-testid="product-space-relation-my-circles"
              className="mt-[12px] grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-[10px] rounded-lg px-[10px] py-[9px] text-left hover:bg-foreground/4"
              onClick={() => { setView('circles') }}
            >
              <Circle className="size-[14px] shrink-0 text-accent" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-[14px] font-semibold">
                  {t('homeSpace.context.myCircles')}
                </span>
                <span className="text-[14px] text-muted-foreground">
                  {t('homeSpace.context.circlesCount', {
                    count: creatorCircles.length,
                  })}
                </span>
              </span>
              <ChevronRight className="size-[14px] shrink-0 text-muted-foreground" />
            </button>
          )}
        </div>
      )}
    </section>
  )
}
