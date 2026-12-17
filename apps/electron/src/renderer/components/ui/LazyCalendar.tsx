/**
 * LazyCalendar (POO-414 R5) — lazy boundary for the react-day-picker calendar.
 * `react-day-picker` leaves the first-screen static closure: the only in-app
 * render point (LabelValuePopover's nested date popover) loads the chunk when
 * the calendar actually opens. The placeholder mirrors a single-month grid
 * (7 × 2rem cells + caption ≈ 320px tall at the popover's 220px width);
 * failures stay scoped to the calendar with retry (rule 02 / PERFR-04).
 */

import * as React from 'react'
import { LazyBoundary, loadChunkWithFreshUrl, pickChunkExport } from '@polo-ai/ui'
import type { DayPicker } from 'react-day-picker'
import { cn } from '@/lib/utils'

/** Factory, not a shared instance: LazyBoundary re-runs it to build a fresh lazy on retry. */
const createLazyCalendar = () =>
  React.lazy(() =>
    loadChunkWithFreshUrl(() => import('./calendar'))().then((module) => ({
      default: pickChunkExport(module, 'Calendar') as typeof import('./calendar')['Calendar'],
    })),
  )

/** Same props as the real calendar; type-only import, erased at runtime. */
type CalendarProps = React.ComponentProps<typeof DayPicker>

/** Same-size skeleton of a default single-month calendar. */
function CalendarPlaceholder({ className }: { className?: string }) {
  return (
    <div
      className={cn('p-3', className)}
      data-testid="calendar-loading"
      aria-hidden="true"
    >
      <div className="flex flex-col gap-2">
        <div className="h-8 rounded-[5px] bg-muted/50 animate-pulse" />
        {[0, 1, 2, 3, 4].map((row) => (
          <div key={row} className="flex gap-1">
            {Array.from({ length: 7 }, (_, day) => (
              <div key={day} className="h-8 flex-1 rounded-[5px] bg-muted/40 animate-pulse" />
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}

export function LazyCalendar({ className, ...props }: CalendarProps) {
  return (
    <LazyBoundary
      placeholder={<CalendarPlaceholder className={className} />}
      createLazyComponent={createLazyCalendar}
    >
      {(Calendar) => <Calendar className={className} {...props} />}
    </LazyBoundary>
  )
}
