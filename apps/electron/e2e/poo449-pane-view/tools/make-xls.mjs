/**
 * POO-449 U0 one-shot fixture helper: writes a REAL BIFF8 .xls (legacy
 * Excel) via the SheetJS copy already in the repo tree (xlsx@0.18.5, pulled
 * in by markitdown-js). This machine has no usable LibreOffice, so the
 * plan's soffice xlsx→xls route is replaced by SheetJS's own BIFF8 writer.
 *
 * Usage: bun tools/make-xls.mjs <output.xls>
 */
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'

const here = new URL('.', import.meta.url).pathname
// <repo>/package.json — four levels up from tools/.
const repo = new URL('../../../..', import.meta.url).pathname
const require = createRequire(repo + 'package.json')
const XLSX = require('xlsx')

const out = process.argv[2]
if (!out) {
  console.error('usage: bun tools/make-xls.mjs <output.xls>')
  process.exit(1)
}

// Synthetic 星野科技 sample data — no real user data.
const rows = [
  ['月份', '收入（万元）', '支出（万元）', '结余（万元）'],
  ['2026-07', 128.4, 96.2, 32.2],
  ['2026-08', 132.7, 101.8, 30.9],
  ['2026-09', 141.0, 99.5, 41.5],
  ['2026-10', 138.3, 104.1, 34.2],
  ['2026-11', 150.6, 108.9, 41.7],
  ['2026-12', 146.9, 103.4, 43.5],
  [],
  ['说明：合成样例数据（星野科技），不含真实用户数据。'],
]

const wb = XLSX.utils.book_new()
const ws = XLSX.utils.aoa_to_sheet(rows)
ws['!cols'] = [{ wch: 10 }, { wch: 14 }, { wch: 14 }, { wch: 14 }]
XLSX.utils.book_append_sheet(wb, ws, '季度收支')

const buf = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' })
writeFileSync(out, buf)
console.log(`make-xls: wrote ${out} (${buf.length} bytes, magic ${Buffer.from(buf.slice(0, 8)).toString('hex')})`)
void here
