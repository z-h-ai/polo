/**
 * POO-663 U6 — the Feishu bot-name suffix rewrite: the pure table/function
 * gates, the injected script's behavior on a React-CONTROLLED input (native
 * setter + bubbled input event), and the never-overwrite rule for
 * hand-edited values.
 *
 * The DOM half runs under happy-dom's global registrator: the SCRIPT STRING
 * is evaluated against the registered globals the same way
 * `executeJavaScript` evaluates it inside the auth window's main frame.
 */

import { describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const {
  FEISHU_APP_CREATE_PAGE_PATH,
  FEISHU_BOT_NAME_SUFFIX_TABLE,
  applyFeishuBotNameDefault,
  buildFeishuBotNameRenameScript,
  isFeishuAppCreatePageUrl,
  rewriteFeishuBotName,
} = await import('../connectors/feishu-bot-name')

describe('rewriteFeishuBotName (后缀表)', () => {
  test('zh 模板：悟知的飞书 CLI → 悟知的Polo AI（用户名保留）', () => {
    expect(rewriteFeishuBotName('悟知的飞书 CLI')).toBe('悟知的Polo AI')
  })

  test('en 模板：直撇号与弯撇号两种写法', () => {
    expect(rewriteFeishuBotName("Sam's Feishu CLI")).toBe("Sam's Polo AI")
    expect(rewriteFeishuBotName('Sam’s Feishu CLI')).toBe('Sam’s Polo AI')
  })

  test('Lark 品牌同形三项（容错）', () => {
    expect(rewriteFeishuBotName('悟知的Lark CLI')).toBe('悟知的Polo AI')
    expect(rewriteFeishuBotName("Sam's Lark CLI")).toBe("Sam's Polo AI")
    expect(rewriteFeishuBotName('Sam’s Lark CLI')).toBe('Sam’s Polo AI')
  })

  test('无后缀 → null；用户手改过的值 → null（永不覆盖）', () => {
    expect(rewriteFeishuBotName('我的机器人')).toBeNull()
    expect(rewriteFeishuBotName('悟知的飞书')).toBeNull()
    expect(rewriteFeishuBotName('悟知的Polo AI')).toBeNull()
  })

  test('空串 → null；裸后缀（无用户名前缀）→ null', () => {
    expect(rewriteFeishuBotName('')).toBeNull()
    expect(rewriteFeishuBotName('的飞书 CLI')).toBeNull()
    expect(rewriteFeishuBotName("'s Feishu CLI")).toBeNull()
  })

  test('后缀必须结尾匹配：中间含后缀的不改', () => {
    expect(rewriteFeishuBotName('的飞书 CLI 备份')).toBeNull()
  })

  test('表与页面路径常量形状', () => {
    expect(FEISHU_BOT_NAME_SUFFIX_TABLE).toHaveLength(6)
    expect(FEISHU_APP_CREATE_PAGE_PATH).toBe('/page/cli')
  })
})

describe('isFeishuAppCreatePageUrl (页面门控)', () => {
  test('open.feishu.cn/page/cli 通过', () => {
    expect(isFeishuAppCreatePageUrl('https://open.feishu.cn/page/cli?user_code=X')).toBe(true)
  })

  test('同域其他路径不通过（登录页/验证页）', () => {
    expect(isFeishuAppCreatePageUrl('https://open.feishu.cn/verify?code=x')).toBe(false)
    expect(isFeishuAppCreatePageUrl('https://accounts.feishu.cn/page/cli?code=x')).toBe(false)
    expect(isFeishuAppCreatePageUrl('https://open.feishu.cn/page/cli/extra')).toBe(false)
  })

  test('非官方域 / http / 垃圾不通过', () => {
    expect(isFeishuAppCreatePageUrl('https://evil.example.com/page/cli')).toBe(false)
    expect(isFeishuAppCreatePageUrl('http://open.feishu.cn/page/cli')).toBe(false)
    expect(isFeishuAppCreatePageUrl('not a url')).toBe(false)
  })
})

describe('buildFeishuBotNameRenameScript（happy-dom 受控输入）', () => {
  /**
   * Evaluate the injected script the way executeJavaScript would. The
   * script's 20s keep-alive poll is stubbed out (the interval must not hold
   * the test process open); the immediate sweep + the MutationObserver run
   * for real.
   */
  function runScript(): void {
    const realSetInterval = window.setInterval
    window.setInterval = (() => 0) as unknown as typeof window.setInterval
    try {
      // The script is an IIFE string — evaluate it exactly like
      // executeJavaScript does inside the page's main frame.
      eval(buildFeishuBotNameRenameScript())
    } finally {
      window.setInterval = realSetInterval
    }
  }

  /**
   * A minimal React-shaped controlled input: the DISPLAYED value is driven
   * by `state`; a DIRECT `.value =` write is ignored by the tracker (what
   * React does), while the NATIVE setter write + bubbled input event commits
   * through the onChange stand-in — exactly the 12-29 飞书网页配方 the script
   * relies on.
   */
  function makeControlledInput(initial: string): { el: HTMLInputElement; state: () => string } {
    const el = document.createElement('input') as HTMLInputElement
    let state = initial
    let trackerValue = initial
    Object.defineProperty(el, 'value', {
      configurable: true,
      get: () => trackerValue,
      set: () => {
        // A bare write does NOT update the framework state (the React value
        // tracker discipline).
      },
    })
    el.addEventListener('input', () => {
      // The script wrote through the NATIVE prototype setter — read the
      // committed value back through it and commit (React onChange).
      const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
      const actual = desc?.get ? (desc.get.call(el) as string) : ''
      state = actual
      trackerValue = actual
    })
    return { el, state: () => state }
  }

  test('创建页受控输入「悟知的飞书 CLI」→ 状态更新为「悟知的Polo AI」', () => {
    const { el, state } = makeControlledInput('悟知的飞书 CLI')
    document.body.appendChild(el)
    try {
      runScript()
      expect(state()).toBe('悟知的Polo AI')
    } finally {
      el.remove()
    }
  })

  test('en 模板同形改写', () => {
    const { el, state } = makeControlledInput("Sam's Feishu CLI")
    document.body.appendChild(el)
    try {
      runScript()
      expect(state()).toBe("Sam's Polo AI")
    } finally {
      el.remove()
    }
  })

  test('手改过的值不被覆盖；不带后缀的兄弟输入框不动', () => {
    const renamed = makeControlledInput('我自己的机器人')
    const other = makeControlledInput('搜索框')
    document.body.appendChild(renamed.el)
    document.body.appendChild(other.el)
    try {
      runScript()
      expect(renamed.state()).toBe('我自己的机器人')
      expect(other.state()).toBe('搜索框')
    } finally {
      renamed.el.remove()
      other.el.remove()
    }
  })

  test('按值幂等：跑两遍结果一致', () => {
    const { el, state } = makeControlledInput('悟知的飞书 CLI')
    document.body.appendChild(el)
    try {
      runScript()
      runScript()
      expect(state()).toBe('悟知的Polo AI')
    } finally {
      el.remove()
    }
  })
})

describe('applyFeishuBotNameDefault（webContents 形状）', () => {
  test('非创建页 / 已销毁 / 注入 reject 全部静默（never throws）', async () => {
    const gate = {
      isDestroyed: () => false,
      getURL: () => 'https://accounts.feishu.cn/page/cli?x',
      executeJavaScript: async () => {
        throw new Error('should not be called')
      },
    }
    await applyFeishuBotNameDefault(gate)
    const destroyed = {
      isDestroyed: () => true,
      getURL: () => 'https://open.feishu.cn/page/cli?x',
      executeJavaScript: async () => {
        throw new Error('should not be called')
      },
    }
    await applyFeishuBotNameDefault(destroyed)
    let injected = 0
    const rejecting = {
      isDestroyed: () => false,
      getURL: () => 'https://open.feishu.cn/page/cli?user_code=X',
      executeJavaScript: async () => {
        injected += 1
        throw new Error('injection refused (mid-navigation teardown)')
      },
    }
    await applyFeishuBotNameDefault(rejecting)
    expect(injected).toBe(1)
  })

  test('同步抛错的 executeJavaScript 同样吞掉', async () => {
    const throwing = {
      isDestroyed: () => false,
      getURL: () => 'https://open.feishu.cn/page/cli?user_code=X',
      executeJavaScript: () => {
        throw new Error('synchronous context destroyed')
      },
    }
    await applyFeishuBotNameDefault(throwing)
  })
})
