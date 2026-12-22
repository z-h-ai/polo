/**
 * POO-484 — DMG 双击自动安装：失败对话框与只读卷确认框。
 *
 * showMessageBox 依赖注入（terminal-command-dialog.ts 的同款做法），文案由
 * locale 表提供。spec：失败警告框按钮 [仍打开（默认）/ 退出]；launch_failed
 * 用单独文案；只读卷确认框 [移动（默认）/ 继续]。对话框本身打不开时按用户
 * 会选的默认项降级（失败框 → 仍打开；确认框 → 继续），绝不卡死交接。
 */

import type { MessageBoxOptions } from 'electron'
import {
  failureHint,
  installCopyFor,
  reasonLine,
  type InstallLocale,
} from './locale'

export interface MessageBoxLike {
  (options: MessageBoxOptions): Promise<{ response: number }>
}

/** 失败对话框（DMG-A05）。返回用户选择；对话框异常 → 'still_open'（默认项）。 */
export async function showInstallFailureDialog(options: {
  showMessageBox: MessageBoxLike
  locale: InstallLocale
  reasonCode: string
}): Promise<'still_open' | 'quit'> {
  const copy = installCopyFor(options.locale)
  const detail = [reasonLine(copy, options.reasonCode), failureHint(copy, options.reasonCode)]
    .join('\n\n')
  try {
    const { response } = await options.showMessageBox({
      type: 'warning',
      title: copy.failureTitle,
      message: copy.failureTitle,
      detail,
      buttons: [copy.buttonStillOpen, copy.buttonQuit],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    })
    return response === 1 ? 'quit' : 'still_open'
  } catch {
    return 'still_open'
  }
}

/** 只读卷确认框（DMG-A07）。返回用户选择；对话框异常 → 'continue'（原地运行）。 */
export async function showReadOnlyMoveDialog(options: {
  showMessageBox: MessageBoxLike
  locale: InstallLocale
}): Promise<'move' | 'continue'> {
  const copy = installCopyFor(options.locale)
  try {
    const { response } = await options.showMessageBox({
      type: 'info',
      title: copy.readonlyTitle,
      message: copy.readonlyTitle,
      detail: copy.readonlyDetail,
      buttons: [copy.buttonMove, copy.buttonContinue],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    })
    return response === 0 ? 'move' : 'continue'
  } catch {
    return 'continue'
  }
}
