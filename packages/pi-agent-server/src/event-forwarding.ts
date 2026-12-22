/**
 * POO-439 — subprocess → main-process event forwarding helpers.
 *
 * The Pi agent loop emits `message_update` with the incremental
 * `assistantMessageEvent` PLUS two full snapshots of the partial message:
 * the top-level `message` (agent-loop.js) and, on every pi-ai
 * text/thinking/toolcall incremental event, `assistantMessageEvent.partial`
 * (pi-ai types: each event carries the whole `AssistantMessage` built so
 * far). Both snapshots grow with every delta, so a long reply re-shipped
 * its entire text TWICE per event over the subprocess pipe (stdio JSONL).
 * Every consumer of the forwarded event reads only the change fields —
 * `assistantMessageEvent.type`/`contentIndex`/`delta` (pi-event-adapter.ts:397,
 * app-sdk-session.ts:1376 — verified by a full-repo search, including the
 * renderer and browser bundles) — so the snapshots are stripped before the
 * wire. `message_end` (which legitimately carries the final message and IS
 * read) passes through untouched.
 */

/**
 * Strip the full-message snapshots (top-level `message` and
 * `assistantMessageEvent.partial`) from a `message_update` event.
 * Non-message_update events are returned unchanged.
 */
export function stripMessageSnapshot<T extends Record<string, unknown>>(event: T): Record<string, unknown> {
  if (event.type !== 'message_update') return event;
  const { message: _fullMessageSnapshot, ...deltaOnly } = event;
  // `deltaOnly` is Omit<T, 'message'> and carries no known keys — read the
  // change fields through the record view.
  const deltaFields = deltaOnly as Record<string, unknown>;
  const assistantMessageEvent = deltaFields.assistantMessageEvent as Record<string, unknown> | undefined;
  if (assistantMessageEvent && typeof assistantMessageEvent === 'object') {
    // pi-ai's incremental events also carry `partial` (the whole AssistantMessage
    // so far) — grows with every delta; `*_end` events carry `content` (the whole
    // block's text — one shot per content block, 34% of the stripped volume on a
    // 60-segment reply). No consumer reads either (pi-event-adapter.ts and
    // app-sdk-session.ts read only type/contentIndex/delta); strip both.
    const { partial: _partialMessageSnapshot, content: _endContent, ...changeFields } = assistantMessageEvent as Record<string, unknown> & { partial?: unknown; content?: unknown };
    deltaFields.assistantMessageEvent = changeFields;
  }
  return deltaFields;
}

