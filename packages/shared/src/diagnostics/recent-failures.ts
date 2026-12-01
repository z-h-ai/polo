/**
 * Ring of the most recent failed admin requests (POO-222 K1).
 *
 * Feeds the one-click feedback package (K3, OBS-SRV-05) and the request-id
 * tracing work (K5). Holds structured metadata only — method, path template,
 * status, error code, request id, client trace id, duration — never bodies,
 * headers or tokens. Every string is scrubbed on entry so the ring can be
 * serialized as-is.
 */
import { scrubDiagString } from './sanitize.ts';

export const RECENT_ADMIN_FAILURE_LIMIT = 50;

export interface RecentAdminFailure {
  at: string;
  method: string;
  pathTemplate: string;
  errorCode: string;
  status?: number;
  requestId?: string;
  /** POO-224 K5: the client's `x-polo-trace-id` for this request. */
  traceId?: string;
  durationMs: number;
}

export interface RecentAdminFailureInput {
  method: string;
  pathTemplate: string;
  errorCode: string;
  status?: number;
  requestId?: string;
  traceId?: string;
  durationMs: number;
}

const ring: RecentAdminFailure[] = [];

export function recordRecentAdminFailure(input: RecentAdminFailureInput): void {
  const entry: RecentAdminFailure = {
    at: new Date().toISOString(),
    method: scrubDiagString(input.method),
    pathTemplate: scrubDiagString(input.pathTemplate),
    errorCode: scrubDiagString(input.errorCode),
    ...(typeof input.status === 'number' && Number.isFinite(input.status)
      ? { status: input.status }
      : {}),
    ...(input.requestId ? { requestId: scrubDiagString(input.requestId) } : {}),
    ...(input.traceId ? { traceId: scrubDiagString(input.traceId) } : {}),
    durationMs: Number.isFinite(input.durationMs) ? Math.max(0, Math.round(input.durationMs)) : 0,
  };
  ring.push(entry);
  while (ring.length > RECENT_ADMIN_FAILURE_LIMIT) ring.shift();
}

/** Oldest first. Returns a copy so callers cannot mutate the ring. */
export function getRecentAdminFailures(): readonly RecentAdminFailure[] {
  return ring.map(entry => ({ ...entry }));
}

export function clearRecentAdminFailures(): void {
  ring.length = 0;
}
