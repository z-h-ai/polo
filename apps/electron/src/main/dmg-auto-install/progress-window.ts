/**
 * POO-484 — DMG 双击自动安装：Electron 自绘小进度窗。
 *
 * 设计原则（facts.md §6 反复强调，原样继承）：**进度 UI 绝不允许阻断或中断
 * 安装** —— 本文件每个入口都可能整体降级为 NOOP，任何异常（窗口创建、
 * 加载、阶段刷新、菜单设置）都被吞掉并回到无 UI 安装。
 *
 * 规格（plan.md「进度窗与文案」）：约 340×140、frameless、不可缩放、
 * alwaysOnTop、显示但不抢焦点；中央两行 = 标题「正在安装 Polo AI」+ 阶段
 * 副标题；白/深色随系统（CSS prefers-color-scheme）。交接期间给应用设极简
 * 菜单（关于/隐藏，本地化；复审修复后无「退出」项）。app.exit 前由交接
 * 编排器先调 close()。
 *
 * 交接期间禁止退出（审查 P2-14）：窗口 closable:false（用户不可点关）；
 * app 层的 before-quit 拦截在编排器（index.ts）里做。did-finish-load 后会把
 * 缓存的最新阶段文案补发一次（审查 P2-16）：加载完成前发出的阶段刷新会被
 * 页面重载冲掉，补发保证副标题不落后。
 */

import { BrowserWindow, Menu, app } from 'electron'
import { stageLabel, type InstallCopy, type ProgressStageKey } from './locale'
import { createStageTextBuffer } from './progress-stage-buffer'
import { mainLog } from '../logger'

export interface ProgressUiHandle {
  /** 切换阶段副标题（四展示阶段；replacing 复用 copying 文案）。 */
  setStage(stage: ProgressStageKey): void
  /** 关窗（app.exit 前调用）；destroy 不走 close 生命周期，最干净。 */
  close(): void
}

const NOOP_HANDLE: ProgressUiHandle = {
  setStage() { /* 降级：无 UI 安装 */ },
  close() { /* 降级：无 UI 安装 */ },
}

const WINDOW_WIDTH = 340
const WINDOW_HEIGHT = 140

function buildHtml(copy: InstallCopy, initialStage: ProgressStageKey): string {
  const title = escapeHtml(copy.progressTitle)
  const subtitle = escapeHtml(stageLabel(copy, initialStage))
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root { color-scheme: light dark; }
  html, body {
    margin: 0; height: 100%;
    font-family: -apple-system, "PingFang SC", "Helvetica Neue", sans-serif;
    user-select: none; cursor: default;
  }
  body {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 10px; background: canvas; color: canvastext;
  }
  #title { font-size: 15px; font-weight: 600; }
  #subtitle { font-size: 12px; opacity: 0.72; }
</style>
</head>
<body>
  <div id="title">${title}</div>
  <div id="subtitle">${subtitle}</div>
  <script>
    window.__setStage = function (text) {
      document.getElementById('subtitle').textContent = text
    }
  </script>
</body>
</html>`
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * 极简应用菜单（关于/隐藏）。复审修复：移除「退出」项 —— 交接期退出路径
 * 收窄（退出被 before-quit 守卫吞掉、系统关停的取舍见 index.ts
 * blockQuitDuringHandoff 注释），菜单里再放一个必然无效的「退出」只会误导。
 * 失败只影响菜单外观，不抛出。menuQuit 文案保留在 locale（键集合稳定）。
 */
function applyMinimalMenu(copy: InstallCopy): void {
  const menu = Menu.buildFromTemplate([
    { role: 'about', label: copy.menuAbout },
    { role: 'hide', label: copy.menuHide },
  ])
  Menu.setApplicationMenu(menu)
}

/**
 * 创建进度窗。失败 → NOOP（无 UI 继续安装）。窗口是交接期间唯一可见窗口；
 * 被意外关掉也不会退出应用（darwin 的 window-all-closed 不退出）。
 * 交接期间 closable:false（审查 P2-14）：交接未完成前用户不能关掉它。
 */
export function createInstallProgressUi(copy: InstallCopy): ProgressUiHandle {
  // 菜单与窗口各自兜底（审查接受项的顺手修）：菜单失败不该连累窗口创建。
  try {
    applyMinimalMenu(copy)
  } catch (error) {
    mainLog.warn('[dmg-install] progress menu unavailable (non-fatal)', {
      error: error instanceof Error ? error.message : String(error),
    })
  }

  let win: BrowserWindow | null = null
  try {
    win = new BrowserWindow({
      width: WINDOW_WIDTH,
      height: WINDOW_HEIGHT,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      closable: false,
      skipTaskbar: false,
      alwaysOnTop: true,
      center: true,
      hasShadow: true,
      title: copy.progressTitle,
      titleBarStyle: 'hidden',
      webPreferences: {
        // 纯静态 HTML，无 preload、无 node 集成、无 IPC —— 不新增 IPC 通道。
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    })
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildHtml(copy, 'preparing'))}`)
    // 显示但不抢焦点（双击 DMG 的 Finder 窗口仍是前台）。
    win.showInactive()
  } catch (error) {
    mainLog.warn('[dmg-install] progress window unavailable, continuing without UI', {
      error: error instanceof Error ? error.message : String(error),
    })
    try {
      win?.destroy()
    } catch { /* 忽略 */ }
    return NOOP_HANDLE
  }

  const windowRef = win
  // 最新阶段文案缓存：did-finish-load 后补发一次（审查 P2-16），加载完成前
  // 发出的刷新会被页面加载冲掉。
  const stageText = createStageTextBuffer()
  const sendStage = (text: string): void => {
    void windowRef.webContents
      .executeJavaScript(`window.__setStage(${JSON.stringify(text)})`, false)
      .catch(() => { /* 阶段刷新失败降级 */ })
  }
  try {
    windowRef.webContents.on('did-finish-load', () => {
      try {
        const text = stageText.current()
        if (text !== null && !windowRef.isDestroyed()) sendStage(text)
      } catch { /* 补发失败降级 */ }
    })
  } catch { /* 事件挂不上只影响补发，不影响安装 */ }

  return {
    setStage(stage: ProgressStageKey): void {
      try {
        const text = stageLabel(copy, stage)
        stageText.set(text)
        if (windowRef.isDestroyed()) return
        sendStage(text)
      } catch (error) {
        mainLog.warn('[dmg-install] progress stage update failed (non-fatal)', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
    close(): void {
      try {
        if (!windowRef.isDestroyed()) windowRef.destroy()
      } catch { /* 忽略 */ }
    },
  }
}

/** app.getName() 在交接期已由 index.ts 设定（'Polo AI'）。 */
export function currentAppName(): string {
  try {
    return app.getName()
  } catch {
    return 'Polo AI'
  }
}
