/**
 * POO-359 branch-files harness host page: a MINIMAL anchor. Unlike POO-304,
 * this harness drives the REAL BrowserAreaManager / SessionManager / files
 * RPC from the harness MAIN process — the host window only anchors the
 * window-manager identity (webContents id ↔ workspace mapping) and reports
 * readiness to the main-process runner. No production UI is mounted here.
 */
declare global {
  interface Window {
    __harness?: Record<string, unknown>
  }
}

window.__harness = {
  ready: true,
  reset: () => true,
}

document.getElementById('root')!.innerHTML = [
  '<h1 style="font:600 16px sans-serif;margin:16px">POO-359 branch-files harness host</h1>',
  '<p style="font:13px sans-serif;margin:0 16px;color:#555">',
  '锚点窗口：场景由主进程驱动真实 SessionManager / files RPC / BrowserAreaManager。',
  '文件页签的真实渲染面在 browser-area carrier 窗口（生产 renderer 页）。',
  '</p>',
].join('')
