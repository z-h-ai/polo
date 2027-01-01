import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Brain, ChevronDown, ChevronRight } from 'lucide-react'

/**
 * POO-260 U-C11 — the manage page's disclosure layer (D9/M5/S1＋原则 7).
 *
 * 页首常驻一行能力说明（记什么／存哪／怎么看）；展开层如实列出（与「已记住」
 * 行点开层同一份事实，不两处漂移）：
 * ① 四样：会记什么／在哪看／怎么删／数据存哪；
 * ② 三类本机备注来源上云＋会话原文不出本机；
 * ③ 从现在开始记（开启前的旧会话不回填）；
 * ④ 删号即删／离企即删；
 * ⑤ 关闭开关不清数据（主动关闭不是删除授权，MEM-29）。
 */

export function MemoryDisclosureLayer({ defaultOpen = false, testIdPrefix = 'memory-disclosure' }: {
  defaultOpen?: boolean
  testIdPrefix?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = React.useState(defaultOpen)
  return (
    <div className="rounded-2xl border border-border bg-surface px-[16px] py-[12px]" data-testid={testIdPrefix}>
      <button
        type="button"
        onClick={() => setOpen(value => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-[8px] rounded-lg text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
        data-testid={`${testIdPrefix}-toggle`}
      >
        <Brain className="size-[14px] shrink-0 text-accent" aria-hidden="true" />
        <span className="min-w-0 flex-1 text-[13px] leading-[1.5] text-muted-foreground">
          {t('memory.manage.capabilityLine')}
        </span>
        {open
          ? <ChevronDown className="size-[14px] shrink-0 text-muted-foreground" aria-hidden="true" />
          : <ChevronRight className="size-[14px] shrink-0 text-muted-foreground" aria-hidden="true" />}
      </button>
      {open && (
        <div className="mt-[10px] space-y-[8px] border-t border-border/60 pt-[10px]" data-testid={`${testIdPrefix}-detail`}>
          {([
            'memory.manage.disclosure.what',
            'memory.manage.disclosure.where',
            'memory.manage.disclosure.delete',
            'memory.manage.disclosure.store',
          ] as const).map(key => (
            <p key={key} className="m-0 text-[13px] leading-[1.6] text-foreground-70" data-testid={`${testIdPrefix}-item`}>
              {t(key)}
            </p>
          ))}
          <div className="space-y-[6px] rounded-xl bg-foreground-5 px-[12px] py-[10px]">
            <p className="m-0 text-[12px] font-medium leading-[1.6] text-foreground-70">{t('memory.manage.disclosure.boundaryHeading')}</p>
            {([
              'memory.manage.disclosure.sources',
              'memory.manage.disclosure.noBackfill',
              'memory.manage.disclosure.closeAccount',
              'memory.manage.disclosure.leaveEnterprise',
              'memory.manage.disclosure.switchOff',
            ] as const).map(key => (
              <p key={key} className="m-0 text-[12px] leading-[1.6] text-muted-foreground" data-testid={`${testIdPrefix}-boundary`}>
                {t(key)}
              </p>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
