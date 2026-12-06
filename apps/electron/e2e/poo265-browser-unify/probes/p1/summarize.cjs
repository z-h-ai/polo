'use strict'
// Aggregates output-<CFG>.log files written by main.cjs (one process per configuration) into one table.
// Run: node summarize.cjs
const fs = require('fs')
const path = require('path')
const rows = {}
for (const f of fs.readdirSync(__dirname).filter((n) => /^output-[A-Za-z0-9]+\.log$/.test(n))) {
  for (const line of fs.readFileSync(path.join(__dirname, f), 'utf8').split('\n')) {
    if (!line.startsWith('SUMMARY ')) continue
    const s = JSON.parse(line.slice(8))
    rows[s.cfg] = s
  }
}
const order = ['V', 'H', 'Hfe', 'O', 'D0', 'D1', 'D1s'].filter((k) => rows[k])
const cell = (v) => (v === undefined ? '-' : String(v))
const cols = ['rounds', 'nav_ok', 'exec_ok', 'ax_ok', 'in_prod_ok', 'in_focus_ok', 'cap_ok', 'cap_attempts', 'cap_sizes', 'cap_plain', 'cdp_shot', 'annotated_ok', 'annotated_attempts', 'emu_ok', 'netidle_ok', 'vis_states', 'hasFocus', 'raf', 'ticks', 'nav_ms']
console.log(['cfg', ...cols].join(' | '))
for (const k of order) {
  const s = rows[k]
  console.log([k, ...cols.map((c) => cell(s[c] && typeof s[c] === 'object' ? JSON.stringify(s[c]) : s[c]))].join(' | '))
}
for (const k of order) {
  console.log(`\n[${k}] in_prod`, JSON.stringify(rows[k].in_prod_detail), '| in_focus', JSON.stringify(rows[k].in_focus_detail), '| emu', JSON.stringify(rows[k].emu_detail))
}
