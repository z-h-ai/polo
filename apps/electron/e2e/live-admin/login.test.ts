// login.ts 纯函数的形状钉子：登录走哪条路（resolveLoginMode）。
// 真实地址实例的缺省是全自动（browser-login-real 的密码预登录 + 批准），--manual 才等真人；
// 假服务实例一律由决策端点批准。不起实例、不开浏览器：真链路本身由 browser-login-real.ts
// 的 journey 与真机验收覆盖，这里只钉「缺省不等人」这条规则。

import { describe, expect, it } from 'bun:test'

import { LOGIN_SELECTORS, resolveLoginMode } from './login.ts'

describe('resolveLoginMode（登录走哪条路）', () => {
  it('真实地址实例缺省全自动，不等真人', () => {
    expect(resolveLoginMode(false, false)).toBe('real-auto')
  })

  it('真实地址实例显式 --manual 才等真人在浏览器里确认', () => {
    expect(resolveLoginMode(false, true)).toBe('manual')
  })

  it('假服务实例一律由决策端点批准：--manual 对它无效（假服务里没有真人可等）', () => {
    expect(resolveLoginMode(true, false)).toBe('fake-auto')
    expect(resolveLoginMode(true, true)).toBe('fake-auto')
  })
})

describe('LOGIN_SELECTORS（登录卡选择器，与渲染层 data-testid 对齐）', () => {
  it('登录卡 / 开始按钮 / 等待块 / 已登录落点四个 testid 齐全（客户端已无密码表单，不再有密码类选择器）', () => {
    expect(LOGIN_SELECTORS.loginStep).toBe('[data-testid="admin-login-step"]')
    expect(LOGIN_SELECTORS.browserStart).toBe('[data-testid="admin-browser-login-start"]')
    expect(LOGIN_SELECTORS.browserWaiting).toBe('[data-testid="admin-browser-login-waiting"]')
    expect(LOGIN_SELECTORS.homeHub).toBe('[data-testid="home-app-hub"]')
    expect(Object.values(LOGIN_SELECTORS).some((selector) => /password|identifier/i.test(selector))).toBe(false)
  })
})
