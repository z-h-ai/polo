/**
 * POO-484 — DMG 双击自动安装：zh/en 双语文案表（纯函数）。
 *
 * Polo 主进程没有自己的 i18n 机制（渲染层用 react-i18next），安装交接发生在
 * 渲染层起来之前，所以文案自带双表。POO-580：语言判定改读系统偏好语言
 * （app.getPreferredSystemLanguages()[0]，调用方传入），zh 开头选 zh，其余走 en
 * —— 应用只声明英文本地化时 app.getLocale() 在中文系统也返回 en，不能再用。
 * POO-580：只读兜底确认框移除，buttonMove/buttonContinue/readonlyTitle/
 * readonlyDetail 四键随之删除。键集合必须完全一致 —— 单测（locale 文案键
 * 完整性）保证。语义对齐 facts.md §7（Today 行为参照），文字全部自写。
 */

export type InstallLocale = 'zh' | 'en'

/** 进度窗副标题的四个展示阶段（replacing 归入 copying，规格定四阶段）。 */
export type ProgressStageKey = 'preparing' | 'copying' | 'verifying' | 'launching'

export interface InstallCopy {
  progressTitle: string
  phasePreparing: string
  phaseCopying: string
  phaseVerifying: string
  phaseLaunching: string
  adminPrompt: string
  failureTitle: string
  failureHint: string
  failureHintInstalled: string
  buttonStillOpen: string
  buttonQuit: string
  menuAbout: string
  menuHide: string
  menuQuit: string
  reasonSourceMissing: string
  reasonDiskFull: string
  reasonPermissionDenied: string
  reasonAdminCancelled: string
  reasonCopyFailed: string
  reasonVerifyFailed: string
  reasonStopRunningFailed: string
  reasonReplaceFailed: string
  reasonLaunchFailed: string
  reasonUnknownError: string
}

const zh: InstallCopy = {
  progressTitle: '正在安装 Polo AI',
  phasePreparing: '准备安装…',
  phaseCopying: '正在自动安装到“应用程序”…',
  phaseVerifying: '正在校验…',
  phaseLaunching: '正在打开 Polo AI…',
  adminPrompt: 'Polo AI 需要管理员权限才能安装到“应用程序”。',
  failureTitle: '无法自动安装 Polo AI',
  failureHint: '你可以从当前位置继续使用 Polo AI，之后也可以手动把它拖入“应用程序”。',
  failureHintInstalled: 'Polo AI 已装进“应用程序”，你可以稍后从那里打开，或继续从当前位置使用。',
  // POO-580：失败框默认按钮文案从「仍打开」改为「先这样用」（按钮含义更直白）。
  buttonStillOpen: '先这样用',
  buttonQuit: '退出',
  menuAbout: '关于 Polo AI',
  menuHide: '隐藏 Polo AI',
  menuQuit: '退出 Polo AI',
  reasonSourceMissing: '找不到要安装的应用文件。',
  reasonDiskFull: '磁盘空间不足，请清理后重试。',
  reasonPermissionDenied: '没有写入“应用程序”的权限。',
  reasonAdminCancelled: '管理员授权已取消。',
  reasonCopyFailed: '复制应用文件时出错。',
  reasonVerifyFailed: '安装内容校验未通过。',
  reasonStopRunningFailed: '正在运行的旧版本无法停止。',
  reasonReplaceFailed: '替换已安装的版本时出错。',
  reasonLaunchFailed: '已装进“应用程序”，但无法自动打开。',
  reasonUnknownError: '发生了未知错误。',
}

const en: InstallCopy = {
  progressTitle: 'Installing Polo AI',
  phasePreparing: 'Preparing installation…',
  phaseCopying: 'Installing automatically to Applications…',
  phaseVerifying: 'Verifying…',
  phaseLaunching: 'Opening Polo AI…',
  adminPrompt: 'Polo AI needs administrator permission to install into Applications.',
  failureTitle: 'Polo AI could not be installed automatically',
  failureHint: 'You can keep using Polo AI from its current location, or drag it into Applications manually later.',
  failureHintInstalled: 'Polo AI has been installed to Applications; you can open it from there later, or keep using the current copy.',
  buttonStillOpen: 'Keep Using',
  buttonQuit: 'Quit',
  menuAbout: 'About Polo AI',
  menuHide: 'Hide Polo AI',
  menuQuit: 'Quit Polo AI',
  reasonSourceMissing: 'The application files to install could not be found.',
  reasonDiskFull: 'Not enough disk space. Free up some space and try again.',
  reasonPermissionDenied: 'You do not have permission to write to the Applications folder.',
  reasonAdminCancelled: 'Administrator authorization was cancelled.',
  reasonCopyFailed: 'Copying the application failed.',
  reasonVerifyFailed: 'The installed contents did not pass verification.',
  reasonStopRunningFailed: 'The running previous version could not be stopped.',
  reasonReplaceFailed: 'Replacing the installed version failed.',
  reasonLaunchFailed: 'Polo AI was installed to Applications, but it could not be opened automatically.',
  reasonUnknownError: 'An unexpected error occurred.',
}

const TABLES: Record<InstallLocale, InstallCopy> = { zh, en }

/** zh 开头（zh-CN / zh-TW / zh-Hans-CN…）选 zh，其余 en。 */
export function resolveLocale(osLocale: string | undefined): InstallLocale {
  return (osLocale ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function installCopyFor(locale: InstallLocale): InstallCopy {
  return TABLES[locale]
}

/** 进度阶段 → 副标题文案（四展示阶段；replacing 复用 copying）。 */
export function stageLabel(copy: InstallCopy, stage: ProgressStageKey): string {
  switch (stage) {
    case 'preparing': return copy.phasePreparing
    case 'copying': return copy.phaseCopying
    case 'verifying': return copy.phaseVerifying
    case 'launching': return copy.phaseLaunching
  }
}

/** 原因码 → 对话框里的一句话原因。 */
export function reasonLine(copy: InstallCopy, code: string): string {
  switch (code) {
    case 'source_missing': return copy.reasonSourceMissing
    case 'disk_full': return copy.reasonDiskFull
    case 'permission_denied': return copy.reasonPermissionDenied
    case 'admin_cancelled': return copy.reasonAdminCancelled
    case 'copy_failed': return copy.reasonCopyFailed
    case 'verify_failed': return copy.reasonVerifyFailed
    case 'stop_running_failed': return copy.reasonStopRunningFailed
    case 'replace_failed': return copy.reasonReplaceFailed
    case 'launch_failed': return copy.reasonLaunchFailed
    default: return copy.reasonUnknownError
  }
}

/** 失败对话框的补充提示：装好但没打开（launch_failed）有单独文案。 */
export function failureHint(copy: InstallCopy, code: string): string {
  return code === 'launch_failed' ? copy.failureHintInstalled : copy.failureHint
}
