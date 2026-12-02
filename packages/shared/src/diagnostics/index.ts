/**
 * Client diagnostics (POO-222 K1).
 *
 * - `diag-log.ts`: always-on JSONL event log (main process only, node:fs).
 * - `recent-failures.ts`: ring of recent failed admin requests.
 * - `sanitize.ts`: browser-safe scrubbing shared with `admin/client.ts`.
 *
 * The renderer must not import this entry (it pulls `node:fs`); it reaches the
 * log tail through main-process IPC instead.
 */
export * from './diag-log.ts';
export * from './recent-failures.ts';
export * from './sanitize.ts';
