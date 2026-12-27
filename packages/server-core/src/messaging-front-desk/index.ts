/**
 * POO-514 V6 — the messaging front desk (server core).
 *
 * The gateway seam's brain: rule layer → judge → decision → land session,
 * with every collaborator injected (see types.ts). The production wiring
 * lives in SessionManager (frontDesk); the electron host adapter (V7)
 * consumes the port without touching adapters here.
 */
export * from './types.ts'
export * from './copy.ts'
export * from './state-store.ts'
export * from './project-cards.ts'
export * from './recent-sessions.ts'
export * from './gestures.ts'
export * from './judge.ts'
export * from './prompts.ts'
export * from './front-desk.ts'
