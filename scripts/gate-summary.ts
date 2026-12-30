/**
 * POO-494 — 门禁/预检共用的四字段汇总行。
 *
 * evidence-and-report.md §4 的落盘纪律：结论 + 数字 + 失败清单 + 日志文件路径
 * 回传会话，全量日志落盘。预检（e2e-preflight.ts）与门禁（run-test-lanes.sh、
 * run-directed-tests.ts）输出同一款格式，便于会话侧统一解析：
 *
 *   总结论=green | 检查=5/5 通过 | blocked=无 | 日志=/abs/path.log
 *   总结论=red   | 泳道=1/3 绿   | 失败=heavy | 日志=/abs/path.log
 */

export interface GateSummaryFields {
  /** green = 全绿（含自愈成功）；red = 存在 blocked/失败项；失联 = 读不到结论（POO-622 云门出口 2，与 POO-623 lost 口径统一——失联不是红，不能误导成「门禁测红了」） */
  verdict: 'green' | 'red' | '失联'
  /** 数字字段：如「5/5 通过」「泳道 2/3 绿」 */
  counts: string
  /** 数字字段的键名（默认「检查」） */
  countsKey?: string
  /** 失败/blocked 标识清单；空数组显示「无」 */
  failures: string[]
  /** 失败字段的键名（默认「blocked」） */
  failuresKey?: string
  /** 全量日志的落盘路径（绝对路径） */
  logPath: string
}

export function formatGateSummary(fields: GateSummaryFields): string {
  const countsKey = fields.countsKey ?? '检查'
  const failuresKey = fields.failuresKey ?? 'blocked'
  const failures = fields.failures.length > 0 ? fields.failures.join(',') : '无'
  return [
    `总结论=${fields.verdict}`,
    `${countsKey}=${fields.counts}`,
    `${failuresKey}=${failures}`,
    `日志=${fields.logPath}`,
  ].join(' | ')
}

// CLI：bash 门禁（run-test-lanes.sh）用同一格式化函数输出四字段汇总。
// bun scripts/gate-summary.ts --verdict green --counts "3/3 绿" --counts-key 泳道 \
//   --failures "" --failures-key 失败 --log /abs/path.log
if (import.meta.main) {
  const args = Bun.argv.slice(2)
  const read = (flag: string, fallback = ''): string => {
    const index = args.indexOf(flag)
    return index >= 0 ? (args[index + 1] ?? '') : fallback
  }
  const verdict = read('--verdict') === 'red' ? 'red' : 'green'
  const failures = read('--failures')
  const line = formatGateSummary({
    verdict,
    counts: read('--counts'),
    countsKey: read('--counts-key') || undefined,
    failures: failures === '' ? [] : failures.split(','),
    failuresKey: read('--failures-key') || undefined,
    logPath: read('--log'),
  })
  console.log(line)
}
