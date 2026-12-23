/**
 * POO-480 unit 8 review closing: the shared fence for a parked lastSystemStop
 * tail. The tail is assistant-authored text, but it rides the same
 * reminder-frame fence as every other quoted context wherever it is embedded,
 * so the fence lives in ONE place and both consumers import it (they are two
 * modules of the same package — the import adds no cycle):
 *
 * - SessionManager injects the tail inside a `<system-reminder>` frame
 *   (buildLastSystemStopReminder);
 * - goal-controller injects it inside a `<goal_continuation>` frame
 *   (buildGoalContinuationPrompt).
 *
 * The marker text of BOTH frames is stripped (so a tail cannot close either
 * frame early — e.g. a `</goal_continuation>` inside the tail — or forge
 * structure inside it) and line breaks are collapsed, so the tail stays one
 * line. The length only shrinks, preserving the ≤200-code-point truncation
 * guarantee made at parking time. Applied on the CONSUMER side (review
 * P3-6): every parked tail is fenced wherever it is embedded.
 */
export function sanitizeLastStopTail(tail: string): string {
  return tail
    .replace(/system-reminder/gi, '')
    .replace(/goal_continuation/gi, '')
    .replace(/\r\n?|\n/g, ' ')
}
