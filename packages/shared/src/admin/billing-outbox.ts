import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { billingExternalIdSchema, billingRequestAdmissionSchema, billingUsageSchema, type BillingRuntimeAdmissionInput, type BillingRuntimeUsageInput } from './billing-runtime-contract'

export interface AppBillingJournalScope {
  accountId: string
  adminOrigin: string
  productSpaceId: string
  artifactInstanceId: string
  artifactVersionId: string
}
export interface AssistantBillingJournalScope {
  subjectKind: 'polo_assistant'
  accountId: string
  adminOrigin: string
  productSpaceId: string
}
export type BillingJournalScope = AppBillingJournalScope | AssistantBillingJournalScope
/** POO-247 (BRC): durable per-entry recovery facts. A `pending` receipt must
 * never be re-posted — including after a restart — and the bounded not-found
 * convergence only works if attempts survive relaunches, so BOTH facts live
 * on the journal entry (unlike the 5xx/network backoff, which stays in
 * memory by the POO-256 BREC-03 contract). `version` stays 1 and the field
 * is optional: old entries need no migration, and a rollback to v0.60.1
 * keeps the recovery file on disk (the old read() skips unknown fields). */
export interface BillingEntryRecovery {
  /** The server answered `pending`: only GET polling on the ≥60s clock, never another POST. */
  pendingPoll?: true
  nextPollAt?: number
  /** Persisted 404-attempt counter for admission-phase convergence (BRC-03). */
  notFoundAttempts?: number
}
export interface BillingJournalEntry<S extends BillingJournalScope = BillingJournalScope> {
  version: 1
  key: string
  scope: S
  runId: string
  phase: 'admission' | 'receipt' | 'conflict' | 'rejected'
  admission: BillingRuntimeAdmissionInput
  receipt?: BillingRuntimeUsageInput
  recovery?: BillingEntryRecovery
}
const MAX_ENTRIES = 4096
const MAX_ENTRY_BYTES = 16384
const encoded = (value: unknown) => JSON.stringify(value)
/** Keeps only the known, well-typed recovery fields; any malformed shape is
 * dropped (the entry continues under its base semantics) instead of throwing,
 * so one corrupt historical file can never brick the whole journal. */
function sanitizeRecovery(value: unknown): BillingEntryRecovery | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const source = value as Record<string, unknown>
  const recovery: BillingEntryRecovery = {}
  if (source.pendingPoll === true) recovery.pendingPoll = true
  if (typeof source.nextPollAt === 'number' && Number.isFinite(source.nextPollAt)) recovery.nextPollAt = source.nextPollAt
  if (typeof source.notFoundAttempts === 'number' && Number.isSafeInteger(source.notFoundAttempts) && source.notFoundAttempts >= 0) recovery.notFoundAttempts = source.notFoundAttempts
  return Object.keys(recovery).length > 0 ? recovery : undefined
}
function checkedScope<S extends BillingJournalScope>(value: S): S {
  const assistant = 'subjectKind' in value && value.subjectKind === 'polo_assistant'
  const allowed = assistant ? ['subjectKind', 'accountId', 'adminOrigin', 'productSpaceId'] : ['accountId', 'adminOrigin', 'productSpaceId', 'artifactInstanceId', 'artifactVersionId']
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Invalid billing journal scope')
  if (typeof value.accountId !== 'string' || !value.accountId || value.accountId.length > 128) throw new Error('Invalid billing journal account')
  for (const id of assistant ? [value.productSpaceId] : [value.productSpaceId, (value as AppBillingJournalScope).artifactInstanceId, (value as AppBillingJournalScope).artifactVersionId]) if (!billingExternalIdSchema.safeParse(id).success) throw new Error('Invalid billing journal identity')
  const url = new URL(value.adminOrigin)
  if (url.username || url.password || url.search || url.hash || !['https:', 'http:'].includes(url.protocol)) throw new Error('Invalid billing journal origin')
  return (assistant ? { subjectKind: 'polo_assistant', accountId: value.accountId, adminOrigin: value.adminOrigin, productSpaceId: value.productSpaceId } : { accountId: value.accountId, adminOrigin: value.adminOrigin, productSpaceId: value.productSpaceId, artifactInstanceId: (value as AppBillingJournalScope).artifactInstanceId, artifactVersionId: (value as AppBillingJournalScope).artifactVersionId }) as S
}

/** Persistent ORIGINAL request metadata only. No output, prompts, credentials,
 * response headers or native lease keys can enter this journal. */
export class BillingOutbox<S extends BillingJournalScope = AppBillingJournalScope> {
  constructor(private readonly directory: string) { mkdirSync(directory, { recursive: true, mode: 0o700 }) }
  private key(scope: S, runId: string, requestId: string): string {
    return createHash('sha256').update(encoded([scope, runId, requestId])).digest('hex')
  }
  private path(key: string): string {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid billing journal key')
    return join(this.directory, `${key}.json`)
  }
  private read(key: string): BillingJournalEntry<S> | null {
    const path = this.path(key)
    if (!existsSync(path)) return null
    const text = readFileSync(path, 'utf8')
    if (Buffer.byteLength(text) > MAX_ENTRY_BYTES) throw new Error('Billing journal exceeds bounded metadata')
    const row = JSON.parse(text) as BillingJournalEntry<S>
    if (row.version !== 1 || row.key !== key || !['admission', 'receipt', 'conflict', 'rejected'].includes(row.phase) || Object.keys(row).some(k => !['version', 'key', 'scope', 'runId', 'phase', 'admission', 'receipt', 'recovery'].includes(k))) throw new Error('Invalid billing journal record')
    row.scope = checkedScope(row.scope)
    billingExternalIdSchema.parse(row.runId)
    row.admission = billingRequestAdmissionSchema.parse(row.admission)
    if (row.receipt !== undefined) row.receipt = billingUsageSchema.parse(row.receipt)
    row.recovery = sanitizeRecovery(row.recovery)
    if (this.key(row.scope, row.runId, row.admission.requestId) !== key || row.admission.productSpaceId !== row.scope.productSpaceId || row.receipt && (row.receipt.runId !== row.runId || row.receipt.requestId !== row.admission.requestId || row.receipt.productSpaceId !== row.scope.productSpaceId)) throw new Error('Billing journal identity mismatch')
    return row
  }
  private write(row: BillingJournalEntry<S>): void {
    const body = encoded(row)
    if (Buffer.byteLength(body) > MAX_ENTRY_BYTES) throw new Error('Billing journal exceeds bounded metadata')
    const target = this.path(row.key)
    if (!existsSync(target) && readdirSync(this.directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).length >= MAX_ENTRIES) throw new Error('Billing journal capacity reached')
    const temp = `${target}.${randomUUID()}.tmp`
    const descriptor = openSync(temp, 'wx', 0o600)
    try { writeFileSync(descriptor, body); fsyncSync(descriptor) } finally { closeSync(descriptor) }
    renameSync(temp, target)
    // Sync the directory entry on systems that support fsync of directories.
    try { const dir = openSync(this.directory, 'r'); try { fsyncSync(dir) } finally { closeSync(dir) } } catch {}
  }
  stageAdmission(scopeValue: S, runId: string, input: unknown): string {
    const scope = checkedScope(scopeValue)
    billingExternalIdSchema.parse(runId)
    const admission = billingRequestAdmissionSchema.parse(input)
    if (admission.productSpaceId !== scope.productSpaceId) throw new Error('Billing journal space mismatch')
    const key = this.key(scope, runId, admission.requestId)
    const prior = this.read(key)
    if (prior) {
      // POO-256: a quarantined (conflict/rejected) admission can never be
      // restaged — the server already saw and refused this exact request.
      if (prior.phase === 'conflict' || prior.phase === 'rejected' || encoded(prior.admission) !== encoded(admission)) throw new Error('Original billing admission conflicts')
      return key
    }
    this.write({ version: 1, key, scope, runId, phase: 'admission', admission })
    return key
  }
  stageReceipt(scopeValue: S, input: unknown): string {
    const scope = checkedScope(scopeValue)
    const receipt = billingUsageSchema.parse(input)
    const key = this.key(scope, receipt.runId, receipt.requestId)
    const prior = this.read(key)
    if (!prior || prior.phase === 'conflict' || prior.phase === 'rejected') throw new Error('Original billing admission is unavailable')
    if (prior.receipt && encoded(prior.receipt) !== encoded(receipt)) throw new Error('Original billing receipt conflicts')
    this.write({ ...prior, phase: 'receipt', receipt })
    return key
  }
  entries(accountId: string, adminOrigin: string): BillingJournalEntry<S>[] {
    return this.scopedEntries(accountId, adminOrigin, entry => entry.phase !== 'conflict' && entry.phase !== 'rejected')
  }
  /** POO-256 audit view: entries the server definitively refused (HTTP 400/422). */
  rejectedEntries(accountId: string, adminOrigin: string): BillingJournalEntry<S>[] {
    return this.scopedEntries(accountId, adminOrigin, entry => entry.phase === 'rejected')
  }
  private scopedEntries(accountId: string, adminOrigin: string, keep: (entry: BillingJournalEntry<S>) => boolean): BillingJournalEntry<S>[] {
    const entries: BillingJournalEntry<S>[] = []
    for (const name of readdirSync(this.directory)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
      try {
        const entry = this.read(name.slice(0, -5))
        if (entry && keep(entry) && entry.scope.accountId === accountId && entry.scope.adminOrigin === adminOrigin) entries.push(entry)
      } catch { /* Keep invalid historical evidence; never execute it. */ }
    }
    return entries
  }
  applySettlement(key: string, settlement: 'pending' | 'confirmed' | 'no_charge'): void {
    if (settlement === 'pending') return
    if (settlement !== 'confirmed' && settlement !== 'no_charge') throw new Error('Unknown settlement')
    const path = this.path(key)
    if (existsSync(path)) unlinkSync(path)
  }
  /** Host may discard only a definitively rejected, never-sent admission.
   * This is local queue hygiene, never a fabricated server settlement. */
  discardRejectedAdmission(key: string): void {
    const row = this.read(key)
    if (!row) return
    if (row.phase !== 'admission' || row.receipt) throw new Error('Cannot discard observed billing work')
    unlinkSync(this.path(key))
  }
  markConflict(key: string): void {
    const prior = this.read(key)
    if (prior) this.write({ ...prior, phase: 'conflict' })
  }
  /** POO-256: quarantine a deterministically refused entry (HTTP 400/422 and
   * every non-conflict 409 — POO-247 BRC-01). Like conflict, it never
   * replays; the journal file stays on disk for audit (rejectedEntries)
   * instead of being deleted or retried forever. */
  markRejected(key: string): void {
    const prior = this.read(key)
    if (prior) this.write({ ...prior, phase: 'rejected' })
  }
  /** POO-247 BRC-02: the server answered `pending` — persist the durable GET
   * poll so no path (live settle, recovery sweep, cleanup, restart) ever
   * re-posts this receipt. */
  markPendingPoll(key: string, nextPollAt: number): void {
    const prior = this.read(key)
    if (!prior) return
    this.write({ ...prior, recovery: { ...prior.recovery, pendingPoll: true, nextPollAt } })
  }
  /** POO-424 (review F1): unlink a journal entry whose run THIS client itself
   * terminal-finished and whose follow-up report/inspect the server answered
   * `run_finalized` 409. The server's own finalization answer is the
   * authoritative terminal — the usage facts can never land on a finalized
   * run, so keeping the file would only fill the shared quarantine ring to
   * capacity. No audit record on purpose: the outcome was caused and observed
   * by this client (unlike markRejected, no quarantine event is written).
   * Returns true when an entry was removed. */
  discardFinalizedEntry(key: string): boolean {
    const prior = this.read(key)
    if (!prior) return false
    unlinkSync(this.path(key))
    return true
  }
  /** POO-247 BRC-03: count one persisted not-found observation and return
   * the new total; the caller quarantines once the shared maximum is hit. */
  recordNotFoundAttempt(key: string): number {
    const prior = this.read(key)
    if (!prior) return 0
    const attempts = (prior.recovery?.notFoundAttempts ?? 0) + 1
    this.write({ ...prior, recovery: { ...prior.recovery, notFoundAttempts: attempts } })
    return attempts
  }
}

// Preserve the App API and journal key format for existing installations.
export type AppBillingJournalEntry = BillingJournalEntry<AppBillingJournalScope>
export class AppBillingOutbox extends BillingOutbox<AppBillingJournalScope> {}
