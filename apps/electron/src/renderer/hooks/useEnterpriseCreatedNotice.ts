/**
 * POO-326 U7 (rule 07 / 决定 4): the「已创建企业「X」」toast. The embedded
 * create-enterprise view reports a fresh enterprise id through
 * `onEnterpriseCreated`; App force-reads the space list and calls
 * {@link showEnterpriseCreatedToast} with the name once the read lands. A
 * name that cannot be resolved shows NO toast (failure is silent).
 *
 * Toast contract: id `enterprise-created-<企业 id>` (the same enterprise never
 * re-toasts — sonner updates in place), ~8s duration, one「切换过去」action
 * that dismisses the toast, closes the create-enterprise tab, and only then
 * switches the space. The tab is NOT closed when the user ignores the toast;
 * a restored session never resurrects it (the tab model already excludes
 * create-enterprise from persistence — U5).
 */
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useTabShell } from '@/context/TabShellContext'
import { ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID } from '../../shared/tab-browser-types'

/** How long the creation toast stays up (plan: ~8000ms, default 4s is too short for an actionable toast). */
export const ENTERPRISE_CREATED_TOAST_DURATION_MS = 8000

export interface EnterpriseCreatedNoticeController {
  /**
   * Shows the toast for one fresh enterprise. `switchToSpace` performs the
   * space switch with the space list's own id; the hook closes the embedded
   * create-enterprise tab before invoking it.
   */
  showEnterpriseCreatedToast: (enterprise: { id: string; name: string }, switchToSpace: (enterpriseId: string) => void) => void
}

export function useEnterpriseCreatedNotice(): EnterpriseCreatedNoticeController {
  const { t } = useTranslation()
  const { closeTab } = useTabShell()

  const showEnterpriseCreatedToast = useCallback((
    enterprise: { id: string; name: string },
    switchToSpace: (enterpriseId: string) => void,
  ) => {
    toast.success(t('productSpace.enterpriseCreated', { name: enterprise.name }), {
      id: `enterprise-created-${enterprise.id}`,
      duration: ENTERPRISE_CREATED_TOAST_DURATION_MS,
      action: {
        label: t('productSpace.switchToCreated'),
        onClick: () => {
          toast.dismiss(`enterprise-created-${enterprise.id}`)
          // The create-enterprise tab is a singleton by id; close it before
          // switching so the switch never lands inside the stale create tab.
          closeTab(ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID)
          switchToSpace(enterprise.id)
        },
      },
    })
  }, [t, closeTab])

  return { showEnterpriseCreatedToast }
}
