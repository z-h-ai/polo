/**
 * POO-484 — DMG 双击自动安装：失败对话框。
 *
 * POO-580：只读卷确认框（showReadOnlyMoveDialog）整体移除 —— 双击即静默
 * 安装，只有失败才弹框。
 *
 * showMessageBox 依赖注入（terminal-command-dialog.ts 的同款做法），文案由
 * locale 表提供。spec：失败警告框按钮 [先这样用（默认）/ 退出]；launch_failed
 * 用单独文案。对话框本身打不开时按默认项降级（→ 先这样用），绝不卡死交接。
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

/**
 * 失败对话框（DMG-A05）。返回用户选择；对话框异常 → 'still_open'（默认项，
 * 从当前位置继续正常启动）。
 */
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
