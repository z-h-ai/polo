/**
 * UEV-12 — legacy office conversion (U10): open 旧版报告.doc → confirm →
 * new .docx tab, source sha256 unchanged; cancel → no open. Also the
 * unavailable face for legacy-deck.ppt without LibreOffice.
 * U0 PLACEHOLDER: fill after U10 (U0 already generated and committed the
 * .doc/.xls/.ppt fixtures via textutil + soffice).
 */
import type { Scenario } from './types'

export const LEGACY_OFFICE: Scenario = {
  id: 'UEV-12',
  title: '老格式转换：.doc 确认转开；取消不打开；源文件不变（U10 后填充）',
  unit: 'U10',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-12 not implemented yet — fill when U10 lands. TODO: open 旧版报告.doc → confirm dialog → openFile(新 .docx) + closeTab; sha256/mtime of the source unchanged; cancel branch.')
  },
}
