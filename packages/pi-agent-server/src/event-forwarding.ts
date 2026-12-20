/**
 * POO-439 — subprocess → main-process event forwarding helpers.
 *
 * The Pi agent loop emits `message_update` with BOTH the incremental
 * `assistantMessageEvent` AND a full snapshot of the partial message
 * (`message: { ...partialMessage }`). The snapshot grows with every delta,
 * so a long reply re-shipped its entire text on every event over the
 * subprocess pipe (stdio JSONL). Every consumer of the forwarded event
 * reads only `assistantMessageEvent` (pi-event-adapter.ts:397,
 * app-sdk-session.ts:1376 — verified by a full-repo search), so the
 * snapshot is stripped before the wire. `message_end` (which legitimately
 * carries the final message and IS read) passes through untouched.
 */

/**
 * Strip the full-message snapshot from a `message_update` event.
 * Non-message_update events are returned unchanged.
 */
export function stripMessageSnapshot<T extends Record<string, unknown>>(event: T): Record<string, unknown> {
  if (event.type !== 'message_update') return event;
  const { message: _fullMessageSnapshot, ...deltaOnly } = event;
  return deltaOnly;
}
