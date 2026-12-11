import { WorkbenchMenuSubContent } from '@/components/ui/workbench-controls'
import { Check, Building2, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenuSub,
  StyledDropdownMenuSubTrigger,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
} from '@/components/ui/styled-dropdown'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { cn } from '@/lib/utils'
import { productSpaceAvatarGlyph } from '@/lib/space-initial'

function spaceRoleKey(kind: 'personal' | 'enterprise', role: string): string {
  return kind === 'personal'
    ? 'productSpace.role.personal'
    : `productSpace.role.${role}`
}

export interface ProductSpaceSwitcherProps {
  /**
   * POO-326 U7 (rule 05/06): the bottom「新建企业空间」entry. The host (the
   * account menu) passes it ONLY when `enterprise.canCreate === true` — the
   * gate lives with the entries read; without the action neither the
   * separator nor the entry renders. The click goes through the host's
   * click-time lease check before any tab or browser handoff.
   */
  createEnterpriseAction?: { onOpen: () => void } | null
}

export function ProductSpaceSwitcher({ createEnterpriseAction }: ProductSpaceSwitcherProps = {}) {
  const { t } = useTranslation()
  const space = useOptionalProductSpaceContext()
  if (!space) return null

  const active = space.activeProductSpace
  if (!active) return null

  return (
    <DropdownMenuSub>
      <StyledDropdownMenuSubTrigger data-testid="product-space-switcher">
        <Building2 className="size-3.5" />
        <span className="flex-1">{t('productSpace.switcher.label')}</span>
      </StyledDropdownMenuSubTrigger>
      <WorkbenchMenuSubContent
        className="w-[min(306px,calc(100vw-24px))]"
        minWidth="min-w-0"
      >
        {/* Review #6: readable section label — muted token (AA-compliant),
            not the decorative fg-40. */}
        <div className="px-[9px] pb-[5px] pt-[8px] text-[14px] font-medium text-muted-foreground">
          {t('productSpace.switcher.menuLabel')}
        </div>
        {space.productSpaces.map(item => {
          const selected = item.id === space.activeProductSpaceId
          const restricted = item.kind === 'enterprise' && item.accessMode === 'read_only'
          return (
            <StyledDropdownMenuItem
              key={item.id}
              data-testid="product-space-item"
              data-space-kind={item.kind}
              data-space-name={item.name}
              data-active={selected}
              data-restricted={restricted}
              className={selected ? "bg-foreground-5" : undefined}
              disabled={selected}
              onClick={() => space.onSelectProductSpace(item.id)}
            >
              <span
                className={cn(
                  'flex size-[26px] shrink-0 items-center justify-center rounded-[6px] text-[14px] font-semibold text-accent',
                  'bg-[var(--accent-soft)]',
                )}
              >
                {(() => {
                  // Journey #9: the glyph is localized (never hardcoded CJK)
                  // — zh-Hans renders 我/企, other locales their own word.
                  const glyph = productSpaceAvatarGlyph(item.name, item.kind)
                  return glyph.kind === 'letter' ? glyph.letter : t(glyph.key)
                })()}
              </span>
              <span className="min-w-0 flex-1 truncate">
                {item.name}
                {restricted ? (
                  <span className="ml-1 text-[14px] text-muted-foreground">
                    {t('productSpace.restricted')}
                  </span>
                ) : null}
              </span>
              <span className="text-[14px] text-muted-foreground">
                {t(spaceRoleKey(item.kind, item.kind === 'enterprise' ? item.role : 'personal'))}
              </span>
              {selected ? <Check className="size-3.5 text-success" /> : null}
            </StyledDropdownMenuItem>
          )
        })}
        {/* POO-196 R3 P11: the「创建项目」entry was REMOVED from the space
            menu — the home「项目」区域 is now the only create entry (its
            create button + hosted dialog are reachable from every space's
            home, so personal-only accounts no longer depend on this menu).
            POO-326 U3 (rule 08): the manual「刷新项目」entry is gone too —
            the list keeps itself fresh (focus, menu open, embedded console
            exits, invite deep links). */}
        {/* POO-326 U7 (rule 05/06, Q3-A): list, separator, then「新建企业空间」
            with the plus icon — only while the account may create (the host
            passes the action only for `canCreate === true`); AMN-03's
            separator-without-entry state can never render. */}
        {createEnterpriseAction && (
          <>
            <StyledDropdownMenuSeparator />
            <StyledDropdownMenuItem
              data-testid="product-space-create-enterprise"
              onClick={createEnterpriseAction.onOpen}
            >
              <Plus className="size-3.5" />
              {t('productSpace.switcher.createEnterprise')}
            </StyledDropdownMenuItem>
          </>
        )}
      </WorkbenchMenuSubContent>
    </DropdownMenuSub>
  )
}

/** D-PC-10: the header displays identity; account-menu owns switching. */
export function CurrentProductSpaceLabel() {
  const { t } = useTranslation()
  const active = useOptionalProductSpaceContext()?.activeProductSpace
  if (!active) return null
  return (
    <div data-testid="product-space-current-label" className="flex h-[36px] max-w-[190px] items-center gap-[8px] px-[10px] [@media(max-width:760px)]:max-w-[110px]">
      <span className="size-2 shrink-0 rounded-full bg-accent" />
      <span className="min-w-0 truncate text-[14px] font-semibold text-foreground">{active.name}</span>
      {active.kind === 'enterprise' && active.accessMode === 'read_only' ? (
        <span className="shrink-0 rounded bg-foreground-10 px-1 text-[14px] text-muted-foreground">{t('productSpace.restricted')}</span>
      ) : null}
    </div>
  )
}
