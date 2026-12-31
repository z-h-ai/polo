/**
 * POO-666 — 检查记录、results.json / REPORT.md、ACC 映射、连跑比对（compare）。
 * 判红规则：任何 ok!==true → 退 1；ok:null（not_run）不算绿。
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ConnectorRowRef } from './polo-evidence.ts'

export interface CheckRecord {
  /** 验收场景号（ACC-01…ACC-07）。 */
  acc: string
  /** 步骤编号（01…21）。 */
  phase: string
  name: string
  ok: boolean | null
  detail: string
  /** 证据文件相对 E 目录的路径（或「stdout」）。 */
  evidence: string[]
}

/** 检查名 → ACC 映射（新检查名必须登记，否则按 not-mapped 记 ACC-07 旅程本身）。 */
export const ACC_MAP: Record<string, string> = {
  // 起步（步骤 01-02）
  preflight_eight_items: 'ACC-07',
  fixture_backup_made: 'ACC-06',
  space_match: 'ACC-01',
  instance_seeded_started: 'ACC-01',
  polo_login_ok: 'ACC-01',
  seed_fixture_burned: 'ACC-01',
  boot_state_recorded: 'ACC-01',
  // H01（步骤 03）
  iab_login_ok: 'ACC-01',
  tenant_domain_match: 'ACC-01',
  admin_list_enumerated: 'ACC-06',
  fixed_bot_in_list: 'ACC-02',
  no_orphan_marked_apps: 'ACC-07',
  // 新建路连接（步骤 04-08）
  connect_plus_clicked: 'ACC-01',
  auth_window_attached: 'ACC-01',
  prefill_is_polo_ai: 'ACC-01',
  marker_set_and_accepted: 'ACC-01',
  create_clicked: 'ACC-01',
  authorize_clicked: 'ACC-01',
  diag_connect_finished_ok: 'ACC-01',
  connector_record_connected: 'ACC-01',
  owner_connect_identity: 'ACC-01',
  card_connected: 'ACC-01',
  no_pair_button: 'ACC-01',
  auth_window_closed: 'ACC-01',
  identity_dir_landed: 'ACC-01',
  created_app_recorded: 'ACC-01',
  // 聊天腿（步骤 09-12）
  chat_t1_reached: 'ACC-01',
  chat_t1_delivered: 'ACC-01',
  chat_t1_feishu_reply: 'ACC-01',
  reply_source_line: 'ACC-01',
  chat_t2_image_and_text: 'ACC-03',
  chat_t2_image_landed: 'ACC-03',
  chat_t2_single_reply: 'ACC-03',
  chat_t2_expected_value: 'ACC-03',
  quote_preview_matched: 'ACC-04',
  user_record_quoted: 'ACC-04',
  chat_t3_same_session: 'ACC-04',
  chat_t3_expected_value: 'ACC-04',
  reaction_window_observed: 'ACC-05',
  reaction_diag_noted: 'ACC-05',
  // 断开与清理（步骤 13-17）
  test_bot_disconnected: 'ACC-06',
  cleanup_resolve_three_source: 'ACC-06',
  app_disabled: 'ACC-06',
  app_deleted: 'ACC-06',
  list_count_settled: 'ACC-06',
  no_marked_leftover: 'ACC-06',
  existing_apps_intact: 'ACC-06',
  fixture_appid_match: 'ACC-06',
  // 选已有路（步骤 18-20）
  select_existing_clicked: 'ACC-02',
  fixed_bot_selected: 'ACC-02',
  fixed_settle_ok: 'ACC-02',
  chat_t4_reached: 'ACC-02',
  chat_t4_delivered: 'ACC-02',
  chat_t4_feishu_reply: 'ACC-02',
  // 收尾（步骤 21）
  stop_recap_ok: 'ACC-07',
  instance_stopped: 'ACC-07',
}

/** 检查名 → ACC（未登记的检查归 ACC-07 旅程可重复，并带 not-mapped 标记便于补登记）。 */
export function accOf(name: string): string {
  return ACC_MAP[name] ?? 'ACC-07'
}

/** 判红规则：ok!==true 即红（null=not_run 也算红，不算绿）。 */
export function isGreen(check: Pick<CheckRecord, 'ok'>): boolean {
  return check.ok === true
}

export interface JourneyResults {
  schema_version: 1
  sourceRef: string
  runId: string
  marker: string
  botName: string
  createdApp: { appId: string; name: string; createdAt: string } | null
  fixedBot: string | null
  preflight: unknown
  checks: CheckRecord[]
  needUser: string | null
  residualApps: Array<{ id: string; name: string }>
  turnsUsed: number
  startedAt: string
  finishedAt: string
  exitCode: number
}

/** results.json 落盘（0600；证据目录在仓库外）。 */
export function writeResults(evidenceDir: string, results: JourneyResults): string {
  const file = join(evidenceDir, 'results.json')
  writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`, { mode: 0o600 })
  return file
}

const EXIT_LABELS: Record<number, string> = {
  0: '全绿',
  1: '有检查未过',
  2: '前置不满足且未起任何东西',
  3: '红单需人（NEED_USER）',
  4: '已写出 handoff，等 Agent 结果文件',
  5: '仍有带标记的测试应用残留（清理未完成）',
}

/** REPORT.md 渲染（证据按回执规范；四字段口径在表头）。 */
export function renderReport(results: JourneyResults): string {
  const green = results.checks.filter(isGreen)
  const red = results.checks.filter((c) => !isGreen(c))
  const lines: string[] = []
  lines.push(`# POO-666 飞书全链旅程报告（runId=${results.runId}）`)
  lines.push('')
  lines.push(`- 标记：\`${results.marker}\`　机器人名：\`${results.botName}\``)
  lines.push(`- 时间：${results.startedAt} → ${results.finishedAt}　回合预算使用：${results.turnsUsed}`)
  lines.push(`- 总结论：${EXIT_LABELS[results.exitCode] ?? String(results.exitCode)}（exit=${results.exitCode}）`)
  lines.push(`- 通过数：${green.length}/${results.checks.length}${red.length > 0 ? `　失败清单：${red.map((c) => c.name).join('、')}` : ''}`)
  if (results.needUser) lines.push(`- NEED_USER：${results.needUser}`)
  if (results.residualApps.length > 0) {
    lines.push(`- 残留带标记应用：${results.residualApps.map((a) => `${a.name}(${a.id})`).join('、')}——人工兜底见 README §清理红线`)
  }
  if (results.createdApp) lines.push(`- 本轮自建应用：${results.createdApp.name}（${results.createdApp.appId}）`)
  lines.push('')
  lines.push('| ACC | 步骤 | 检查 | 结果 | 明细 | 证据 |')
  lines.push('|---|---|---|---|---|---|')
  for (const c of results.checks) {
    const verdict = c.ok === true ? 'pass' : c.ok === null ? 'not_run' : 'FAIL'
    lines.push(`| ${c.acc} | ${c.phase} | ${c.name} | ${verdict} | ${c.detail.replaceAll('|', '\\|')} | ${c.evidence.join('、') || '-'} |`)
  }
  lines.push('')
  lines.push(`sourceRef: ${results.sourceRef}`)
  return lines.join('\n')
}

/** REPORT.md 落盘。 */
export function writeReport(evidenceDir: string, results: JourneyResults): string {
  const file = join(evidenceDir, 'REPORT.md')
  writeFileSync(file, `${renderReport(results)}\n`, { mode: 0o600 })
  return file
}

export interface CompareVerdict {
  ok: boolean
  detail: string
}

/**
 * 连跑比对（验收条件 8 / ACC-07）：两份 results.json 的检查名集合相同且全绿才退 0。
 * 集合不同 = 两轮跑的步骤面不一致（不可比）；任何 ok!==true = 不绿。
 */
export function compareResults(a: JourneyResults, b: JourneyResults): CompareVerdict {
  const namesOf = (r: JourneyResults): string[] => r.checks.map((c) => c.name).sort()
  const na = namesOf(a)
  const nb = namesOf(b)
  const sameSet = na.length === nb.length && na.every((n, i) => n === nb[i])
  if (!sameSet) {
    const onlyA = na.filter((n) => !nb.includes(n))
    const onlyB = nb.filter((n) => !na.includes(n))
    return { ok: false, detail: `两轮检查名集合不同：仅A=${onlyA.join('、') || '-'}；仅B=${onlyB.join('、') || '-'}` }
  }
  const redA = a.checks.filter((c) => !isGreen(c))
  const redB = b.checks.filter((c) => !isGreen(c))
  if (redA.length > 0 || redB.length > 0) {
    return { ok: false, detail: `两轮须全绿：A 红 ${redA.length} 条（${redA.map((c) => c.name).join('、')}）；B 红 ${redB.length} 条（${redB.map((c) => c.name).join('、')}）` }
  }
  return { ok: true, detail: `两轮 ${na.length} 条检查集合相同且全绿` }
}

// ---------------------------------------------------------------------------
// 判定组装辅助（journey 步骤里把领域判定折成 CheckRecord）
// ---------------------------------------------------------------------------

export function makeCheck(
  phase: string,
  name: string,
  ok: boolean | null,
  detail: string,
  evidence: string[] = [],
): CheckRecord {
  return { acc: accOf(name), phase, name, ok, detail, evidence }
}

/** 结算判定组（Plan 步骤 7 的五项，全满足才算连上）。 */
export function settleChecks(
  phase: string,
  input: {
    diagOk: boolean
    diagDetail: string
    record: ConnectorRowRef | null
    cardConnected: boolean
    hasPairButton: boolean
    authWindowGone: boolean
  },
  evidence: string[],
): CheckRecord[] {
  const row = input.record
  return [
    makeCheck(phase, 'diag_connect_finished_ok', input.diagOk, input.diagDetail, evidence),
    makeCheck(phase, 'connector_record_connected', row?.row.status === 'connected',
      row ? `连接记录 status=${row.row.status}（account=${row.accountId} space=${row.spaceId}）` : '连接记录无 feishu 行', evidence),
    makeCheck(phase, 'owner_connect_identity', ownerIsConnectIdentity(row),
      row?.row.owner ? `owner.source=${row.row.owner.source}` : '无 owner（未认主）', evidence),
    makeCheck(phase, 'card_connected', input.cardConnected, `卡片 data-status=${input.cardConnected ? 'connected' : '非 connected'}`, evidence),
    makeCheck(phase, 'no_pair_button', input.cardConnected && !input.hasPairButton,
      input.hasPairButton ? '配对按钮仍在场（owner 未定）' : '无配对按钮', evidence),
    makeCheck(phase, 'auth_window_closed', input.authWindowGone, input.authWindowGone ? '授权窗目标已消失（结算自动关窗）' : '授权窗目标仍在', evidence),
  ]
}

function ownerIsConnectIdentity(row: ConnectorRowRef | null): boolean {
  return row?.row.owner?.source === 'connect_identity'
}
