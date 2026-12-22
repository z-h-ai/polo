#!/usr/bin/env bun
/**
 * POO-434「安静纸面」对比图截取工具（U0 现状图 / U1 新版图共用同一方法）。
 *
 * 方法：系统无头 Chrome（--headless=new --remote-debugging-port）+ 原生 CDP 驱动。
 * 深色不用任何仓库代码开关，只用 CDP Emulation.setEmulatedMedia 把
 * prefers-color-scheme 钉成 dark —— 与产品 ThemeProvider 的 system 分支
 * （window.matchMedia）完全同一路径，浅色同理钉成 light，两态都确定性。
 *
 * 已知坑：无头 Chrome 对滚动后截图会出空白。本工具只用
 * Emulation.setDeviceMetricsOverride 设视口，从不滚动；需要整页时用
 * --height 提高视口一次截成（不切片拼接）。
 *
 * 用法（仓库根）：
 *   bun design-demos/polo-ui-overhaul/capture.js --out-dir <目录> [--tag <前缀>]
 *       [--scenes home,chat,settings] [--modes light,dark] [--width 1440] [--height 900]
 * 输出：<out-dir>/<tag><scene>-<mode>.png（tag 默认空，mode ∈ light|dark）
 *
 * 场景 → source-baseline 场景 ID（assets/source-baseline/baseline-manifest.json）：
 *   home     = workspace-home          工作台整页·首页路由（真实 TabShell + ClientHomeRouter）
 *   chat     = assistant-conversation  ChatDisplay 会话流·正常态（App.tsx renderPolo 同装配）
 *   settings = settings-app            设置注册表 app 子页
 * POO-452 B2 新增（第 2 批对话页 6 场景）：
 *   chat-input              = chat-input-container             InputContainer 聊天输入区
 *   chat-turn-card          = chat-turn-card                   TurnCard 平铺任务卡
 *   chat-turn-card-tasks    = chat-turn-card-tasks             TurnCard 多任务嵌套
 *   conversation            = assistant-conversation           ChatDisplay 会话流·正常态
 *   conversation-streaming  = assistant-conversation-streaming ChatDisplay 会话流·流式中
 *   session-list            = assistant-session-list           SessionList 会话导航列表
 * 地址：assets/source-baseline/entries/baseline.html?scene=<ID>&pure=1（file:// 可开）
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
]

const REPO_ROOT = resolve(import.meta.dir, '..', '..')
const BASELINE_URL =
  'file://' +
  join(
    REPO_ROOT,
    '.agents/skills/polo-ai-client-design-system/assets/source-baseline/entries/baseline.html'
  )

const SCENES = {
  home: 'workspace-home',
  // 注意：workspace-assistant-tab 场景的 Polo 标签页要等 TabShellProvider 异步
  // hydrate 后 openApp，与 restore 存在竞争（同一 URL 多次运行结果不一致），
  // 无头截图不可复现；对话页改用 assistant-conversation——同一真实装配
  // （NavigationProvider→ChatDisplay，App.tsx renderPolo 同组合），稳定挂载。
  chat: 'assistant-conversation',
  settings: 'settings-app',
  // POO-452 B2 U0：第 2 批对话页 6 场景（before-b2/ 改前图 + 各单元 after 图共用）。
  'chat-input': 'chat-input-container',
  'chat-turn-card': 'chat-turn-card',
  'chat-turn-card-tasks': 'chat-turn-card-tasks',
  conversation: 'assistant-conversation',
  'conversation-streaming': 'assistant-conversation-streaming',
  'session-list': 'assistant-session-list',
  // POO-452 B2 U1 闸门：六个回复内容块件。
  'genui-card': 'genui-card',
  'genui-app-card': 'genui-app-card',
  'genui-chart': 'genui-chart',
  'image-card-stack': 'image-card-stack',
  'distill-suggestion-card': 'distill-suggestion-card',
  'chat-transfer-row': 'chat-transfer-row',
  // POO-453 B3 U0：第 3 批闸门与回归场景（before-b3/ 改前图 + 各单元 after 图共用）。
  'components-gallery': 'components-gallery',
  // 登录四态（U3 闸门）。
  'login-browser': 'login-browser',
  'login-browser-waiting': 'login-browser-waiting',
  'login-browser-disabled': 'login-browser-disabled',
  'login-error': 'login-error',
  // 首页与圈子（U5 / U2 闸门）。
  'home-page': 'home-page',
  'workspace-circle-detail': 'workspace-circle-detail',
  'circles-list': 'circles-list',
  'circle-detail-content': 'circle-detail-content',
  'circle-detail-updates': 'circle-detail-updates',
  'circle-detail-subscription': 'circle-detail-subscription',
  'circle-detail-support': 'circle-detail-support',
  // 技能 / 提示词 / 自动化（U1 闸门）。
  'project-skills-list': 'project-skills-list',
  'project-prompts-page': 'project-prompts-page',
  'automations-list-panel': 'automations-list-panel',
  'automation-info-page': 'automation-info-page',
  // 空间选择与消息对话框（U3 / U2 闸门）。
  'product-space-select': 'product-space-select',
  'messaging-pairing-code-dialog': 'messaging-pairing-code-dialog',
  'messaging-whatsapp-connect-dialog': 'messaging-whatsapp-connect-dialog',
  // 设置 18 页（U4 闸门；settings = settings-app 同场景的旧键）。
  'settings-profile': 'settings-profile',
  'settings-account-security': 'settings-account-security',
  'settings-account-security-signed-out': 'settings-account-security-signed-out',
  'settings-notifications': 'settings-notifications',
  'settings-conversation': 'settings-conversation',
  'settings-about': 'settings-about',
  'settings-permission-grants': 'settings-permission-grants',
  'settings-appearance': 'settings-appearance',
  'settings-input': 'settings-input',
  'settings-tools': 'settings-tools',
  'settings-workspace': 'settings-workspace',
  'settings-permissions': 'settings-permissions',
  'settings-labels': 'settings-labels',
  'settings-messaging': 'settings-messaging',
  'settings-server': 'settings-server',
  'settings-shortcuts': 'settings-shortcuts',
  'settings-preferences': 'settings-preferences',
}

/**
 * 额外就绪选择器：某些场景是「mount 后异步导航」的，只等 #root 挂载会截到
 * 导航前的分支。截图前轮询等选择器出现；null 表示挂载即就绪。
 */
const SCENE_READY_SELECTOR = {
  home: null, // 首页分支就是终态
  chat: null, // assistant-conversation 直接挂载，无异步导航
  settings: null,
  // POO-452 B2：对话页 6 场景均为直接挂载，无异步导航。
  'chat-input': null,
  'chat-turn-card': null,
  'chat-turn-card-tasks': null,
  conversation: null,
  'conversation-streaming': null,
  'session-list': null,
  'genui-card': null,
  'genui-app-card': null,
  'genui-chart': null,
  'image-card-stack': null,
  'distill-suggestion-card': null,
  'chat-transfer-row': null,
  // POO-453 B3：新增场景除圈子详情深路由外均直接挂载。深路由要等
  // TabShell hydrate 后 navigate 完成（.NavigateOnceToCircleDetail），
  // 用 CircleDetailPage 自己的 testid 做就绪判定。
  'workspace-circle-detail': '[data-testid="circle-detail-page"]',
  'circles-list': null,
  'circle-detail-content': '[data-testid="circle-detail-page"]',
  'circle-detail-updates': '[data-testid="circle-detail-page"]',
  'circle-detail-subscription': '[data-testid="circle-detail-page"]',
  'circle-detail-support': '[data-testid="circle-support-panel"]',
  'project-skills-list': '[data-testid="project-skills-list-panel"]',
  'project-prompts-page': null,
  'automations-list-panel': null,
  'automation-info-page': null,
  'product-space-select': null,
  'messaging-pairing-code-dialog': null,
  'messaging-whatsapp-connect-dialog': null,
  'login-browser': null,
  'login-browser-waiting': null,
  'login-browser-disabled': null,
  'login-error': null,
  'home-page': null,
  'components-gallery': null,
  'settings-profile': null,
  'settings-account-security': null,
  'settings-account-security-signed-out': null,
  'settings-notifications': null,
  'settings-conversation': null,
  'settings-about': null,
  'settings-permission-grants': null,
  'settings-appearance': null,
  'settings-input': null,
  'settings-tools': null,
  'settings-workspace': null,
  'settings-permissions': null,
  'settings-labels': null,
  'settings-messaging': null,
  'settings-server': null,
  'settings-shortcuts': null,
  'settings-preferences': null,
}

function parseArgs(argv) {
  const args = {
    outDir: null,
    tag: '',
    scenes: Object.keys(SCENES),
    modes: ['light', 'dark'],
    width: 1440,
    height: 900,
  }
  const rest = argv.slice(2)
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--out-dir') args.outDir = rest[++i]
    else if (a === '--tag') args.tag = rest[++i]
    else if (a === '--scenes') args.scenes = rest[++i].split(',')
    else if (a === '--modes') args.modes = rest[++i].split(',')
    else if (a === '--width') args.width = Number(rest[++i])
    else if (a === '--height') args.height = Number(rest[++i])
    else throw new Error(`未知参数: ${a}`)
  }
  if (!args.outDir) throw new Error('缺少 --out-dir')
  return args
}

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    try {
      readFileSync(p)
      return p
    } catch {
      /* try next */
    }
  }
  throw new Error('未找到 Chrome，请把路径加进 CHROME_CANDIDATES')
}

/** 启动无头 Chrome，从 stderr 抓 DevTools WebSocket 浏览器端点。 */
async function launchChrome() {
  const chrome = findChrome()
  const profile = mkdtempSync(join(tmpdir(), 'polo-capture-profile-'))
  const child = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  )
  const wsUrl = await new Promise((res, rej) => {
    let buf = ''
    const timer = setTimeout(() => rej(new Error('Chrome 启动超时：未看到 DevTools 端点')), 20000)
    child.stderr.on('data', d => {
      buf += d.toString()
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/)
      if (m) {
        clearTimeout(timer)
        res(m[1])
      }
    })
    child.on('exit', code => {
      clearTimeout(timer)
      rej(new Error(`Chrome 提前退出 code=${code}\n${buf}`))
    })
  })
  return { child, profile, wsUrl }
}

/** 最小 CDP 客户端：id 应答 + 事件监听，支持 flatten 会话。 */
class CDP {
  constructor(ws) {
    this.ws = ws
    this.nextId = 1
    this.pending = new Map()
    this.listeners = []
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data)
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id)
        if (p) {
          this.pending.delete(msg.id)
          if (msg.error) p.rej(new Error(`${msg.error.message} ${msg.error.data ?? ''}`))
          else p.res(msg.result)
        }
      } else {
        for (const l of this.listeners) l(msg)
      }
    })
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    this.ws.send(JSON.stringify(payload))
    return new Promise((res, rej) => this.pending.set(id, { res, rej }))
  }
  waitEvent(method, sessionId, timeoutMs = 30000) {
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`等待事件超时: ${method}`)), timeoutMs)
      const l = msg => {
        if (msg.method !== method) return
        if (sessionId && msg.sessionId !== sessionId) return
        cleanup()
        res(msg.params)
      }
      const cleanup = () => {
        clearTimeout(timer)
        this.listeners = this.listeners.filter(x => x !== l)
      }
      this.listeners.push(l)
    })
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

/**
 * 文档期 shim：拦截 window.electronAPI 赋值，把基线场景会用到但 playground
 * mock 缺失的菜单订阅（如 onMenuCloseTab，TabShell.tsx:304 直调）补成 no-op。
 * 只补交互监听、不改任何视觉路径；仓库文件不动。见 confirmation.md。
 */
const ELECTRONAPI_SHIM = `
(function () {
  var MISSING_SUBS = ['onMenuCloseTab', 'onMenuNewChat', 'onMenuOpenSettings',
    'onMenuKeyboardShortcuts', 'onMenuNewWindowFailed'];
  var real;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    get: function () { return real; },
    set: function (v) {
      real = v;
      if (!v || typeof v !== 'object') return;
      for (var i = 0; i < MISSING_SUBS.length; i++) {
        var n = MISSING_SUBS[i];
        if (typeof v[n] !== 'function') v[n] = function () { return function () {}; };
      }
    },
  });
})()
`

async function main() {
  const args = parseArgs(process.argv)
  const outDir = resolve(args.outDir)
  mkdirSync(outDir, { recursive: true })

  const { child, profile, wsUrl } = await launchChrome()
  try {
    const ws = new WebSocket(wsUrl)
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true })
      ws.addEventListener('error', () => rej(new Error('CDP WebSocket 连接失败')), { once: true })
    })
    const cdp = new CDP(ws)

    for (const scene of args.scenes) {
      const sceneId = SCENES[scene]
      if (!sceneId) throw new Error(`未知场景: ${scene}`)
      for (const mode of args.modes) {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
        await cdp.send('Page.enable', {}, sessionId)
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: ELECTRONAPI_SHIM }, sessionId)
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: args.width,
          height: args.height,
          deviceScaleFactor: 1,
          mobile: false,
        }, sessionId)
        await cdp.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: mode }],
        }, sessionId)

        const url = `${BASELINE_URL}?scene=${sceneId}&pure=1`
        const loaded = cdp.waitEvent('Page.loadEventFired', sessionId)
        await cdp.send('Page.navigate', { url }, sessionId)
        await loaded

        // 就绪判定：#root 已挂载 + html 根元素带上预期的 light/dark 类（ThemeContext 生效）
        // + 场景自己的异步导航完成（SCENE_READY_SELECTOR，如有）。
        const deadline = Date.now() + 30000
        for (;;) {
          const r = await cdp.send('Runtime.evaluate', {
            expression:
              `(() => { const el = document.querySelector('#root'); ` +
              `const cls = document.documentElement.className; ` +
              `const sel = ${JSON.stringify(SCENE_READY_SELECTOR[scene])}; ` +
              `return JSON.stringify({` +
              `mounted: !!(el && el.children.length), ` +
              `modeOk: cls.split(/\\s+/).includes('${mode}'), ` +
              `sceneReady: sel === null || !!document.querySelector(sel) }) })()`,
            returnByValue: true,
          }, sessionId)
          const st = JSON.parse(r.result.value)
          if (st.mounted && st.modeOk && st.sceneReady) break
          if (Date.now() > deadline) {
            throw new Error(`场景 ${scene}/${mode} 未就绪: ${JSON.stringify(st)}`)
          }
          await sleep(200)
        }
        await sleep(800) // 字体/图片/过渡的稳定等待

        // 新无头模式下后台标签页可能拿到上一个目标的旧合成帧；
        // 先激活目标，再用 clip + captureBeyondViewport 强制按当前 DOM 重新渲染。
        await cdp.send('Target.activateTarget', { targetId })
        await sleep(150)
        const shot = await cdp.send('Page.captureScreenshot', {
          format: 'png',
          clip: { x: 0, y: 0, width: args.width, height: args.height, scale: 1 },
          captureBeyondViewport: true,
        }, sessionId)
        const file = join(outDir, `${args.tag}${scene}-${mode}.png`)
        writeFileSync(file, Buffer.from(shot.data, 'base64'))
        console.log(`saved ${file}`)
        await cdp.send('Target.closeTarget', { targetId })
      }
    }
    console.log('done')
  } finally {
    child.kill('SIGTERM')
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      /* profile cleanup best-effort */
    }
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
