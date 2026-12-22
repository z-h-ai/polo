/**
 * POO-484 — DMG 双击自动安装：osascript 管理员提权安装。
 *
 * 命令形态（facts.md §4）：`/usr/bin/osascript -e 'do shell script "<整段
 * set -euo pipefail shell>" [with prompt "<提示>"] with administrator privileges'`。
 * 两层转义都要实现并有单测：shell 片段内的 POSIX 单引号转义、以及把整段
 * shell 塞进 AppleScript 字符串字面量的双引号转义。错误 -128 = 用户取消
 * （判定在 classify.isOsascriptUserCancel）。
 */

import { isOsascriptUserCancel } from './classify'

/** POSIX 单引号转义：'…' 内部单引号写成 '\''（关闭-转义-重开）。 */
export function posixShellQuoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** AppleScript 字符串字面量转义：反斜杠与双引号。 */
export function appleScriptStringLiteral(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export interface PrivilegedInstallPaths {
  /** 当前运行的 DMG bundle（ditto 源）。 */
  sourceAppPath: string
  /** 目标父目录下的暂存目录（先删后用）。 */
  stagingDir: string
  /** 最终目标 bundle（/Applications/<App>.app）。 */
  targetAppPath: string
  /** 旧目标的备份路径。 */
  backupPath: string
}

/**
 * 提权分支的整段安装脚本（facts.md §4 的原子装：ditto → 剥 quarantine →
 * 校验 → backup swap（失败回滚）→ 删 backup）。停旧实例不需要 root，
 * 留在主进程做；脚本里只做文件系统操作。EXIT trap 兜底清理暂存（复审
 * 修复）：osascript 以 root 退出时暂存目录不会以 root 属主残留在
 * /Applications。
 */
export function buildPrivilegedInstallScript(paths: PrivilegedInstallPaths): string {
  const src = posixShellQuoted(paths.sourceAppPath)
  const stage = posixShellQuoted(paths.stagingDir)
  const target = posixShellQuoted(paths.targetAppPath)
  const backup = posixShellQuoted(paths.backupPath)
  return [
    'set -euo pipefail',
    `SRC=${src}`,
    `STAGE=${stage}`,
    `TARGET=${target}`,
    `BACKUP=${backup}`,
    // 复审修复：中途任一步失败（ditto 半路断、校验不过、swap 失败）都会以
    // root 身份退出 —— EXIT trap 兜底清暂存，防 root 属主的暂存目录累积在
    // /Applications。成功路径末尾 trap - EXIT（暂存已 rename 成目标）。
    `trap 'rm -rf "$STAGE"' EXIT`,
    'rm -rf "$STAGE"',
    '/usr/bin/ditto --rsrc "$SRC" "$STAGE"',
    '/usr/bin/xattr -dr com.apple.quarantine "$STAGE" >/dev/null 2>&1 || true',
    'test -f "$STAGE/Contents/Info.plist"',
    'test -n "$(ls -A "$STAGE/Contents/MacOS")"',
    'if [ -e "$TARGET" ]; then mv "$TARGET" "$BACKUP"; fi',
    'if mv "$STAGE" "$TARGET"; then',
    '  rm -rf "$BACKUP"',
    '  trap - EXIT',
    'else',
    '  rm -rf "$STAGE"',
    '  if [ -e "$BACKUP" ]; then mv "$BACKUP" "$TARGET"; fi',
    '  exit 1',
    'fi',
  ].join('\n')
}

export interface OsascriptCommand {
  file: '/usr/bin/osascript'
  args: string[]
}

/** 拼 osascript 命令行：do shell script + 可选 with prompt + with administrator privileges。 */
export function buildOsascriptCommand(
  script: string,
  options: { prompt?: string } = {},
): OsascriptCommand {
  let statement = `do shell script ${appleScriptStringLiteral(script)}`
  if (options.prompt) statement += ` with prompt ${appleScriptStringLiteral(options.prompt)}`
  statement += ' with administrator privileges'
  return { file: '/usr/bin/osascript', args: ['-e', statement] }
}

export interface PrivilegedRunOutcome {
  ok: boolean
  cancelled: boolean
  stderr: string
}

/** osascript 执行（execFile 由 runtime 注入）；-128/取消文本 → cancelled。 */
export async function runPrivilegedInstall(
  command: OsascriptCommand,
  execFile: (
    file: string,
    args: string[],
    options?: { timeout?: number },
  ) => Promise<{ stdout: string; stderr: string }>,
): Promise<PrivilegedRunOutcome> {
  try {
    await execFile(command.file, command.args, { timeout: 15 * 60 * 1000 })
    return { ok: true, cancelled: false, stderr: '' }
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string }
    const stderr = err.stderr ?? err.message ?? ''
    return { ok: false, cancelled: isOsascriptUserCancel({ stdout: err.stdout, stderr: err.stderr }), stderr }
  }
}
