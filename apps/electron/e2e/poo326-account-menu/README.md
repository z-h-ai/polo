# poo326-account-menu E2E

POO-326（右上角账号菜单重构）U8 harness：在真实生产链路上驱动三个内嵌后台入口
（企业管理后台 / 创作者中心 / 新建企业空间）的签票、续期、错误面、创建提示与
回落行为。以 `../poo259-payment-center/` 为模板，**复用其 stub-admin**（本卡
U8 在同一 stub 上增量镜像了 console-handoff 契约 C1–C6，见
`../poo259-payment-center/stub-admin.ts` 头注释与 `__control/console-*` 控制端点；
不经过这些路径时支付行为逐字节不变）。

## 运行

```bash
bun apps/electron/e2e/poo326-account-menu/run.mjs
```

- 产物：`$POO326_BUILD_DIR`（默认 `/tmp/poo326-account-menu/build`）
- 证据：`$POO326_EVIDENCE_DIR`（默认 `/tmp/poo326-account-menu/evidence`），
  `results.json` 聚合每条 check（section/name/ok/detail）与截图。
- 端口每次运行随机挑选；两次运行之间清空 profile 与 stub 状态。
- 单 phase：所有场景在活的应用上驱动（标签打开 / 续期 / 创建 / 回落都无需重启）。
  重启恢复主题（AMN-18）由 `TabShell.admin-console.isolated.ts` 覆盖；
  票据不落盘扫描在 main phase 内对 profile 目录执行。

## 场景（main.ts sections）

- setup：stub 健康、console 姿态清零、壳就绪（entries gates）。
- S01：webview 导航事件探针（`did-start-navigation` 早于绘制提交；收不到则记
  「降级模式」，续期断言退化为只验证恢复）。
- S02：AMN-07——企业管理后台签票进入内嵌标签（无登录页、票片段不进宿主 DOM）、
  重复点击聚焦单例、标签条身份（testid/标题）。
- S03：AMN-10——`phone_verification_required` → 标签内加载免票登录页、无错误
  toast、按「账号×种类」记住被拒（切回不重签）。
- S04：AMN-13——会话过期后自动续期；宿主侧导航/遮盖时间线断言登录页从未无遮盖
  绘制、遮盖层晚于控制台落地才撤。
- S05：规则 10——页内退出（`signedOut=1`）→ 登录页无过期标记、不续期、遮盖撤除；
  stub 侧记录 `x-logout-client: enterprise-admin`。
- S06：规则 12——同源新窗口留在同一标签（guest 原地导航）、跨源交系统浏览器。
- S07：AMN-08/09——创建成功（pushState、整页两种跳转，以及预发实测的第三形态：
  提交后不跳转、停在「企业已创建」成功面板——stub 在提交 ~1.5s 后渲染后台同款
  面板标记与 `polo.product-spaces.refresh` 回执，客户端靠创建页驻留期的成功面板
  轮询取回执 id）→ 强制读 entries 与空间列表 → 「已创建企业「X」」toast →
  点「切换过去」关标签并切换（三形态各自断言）。
- S08：AMN-19/规则 17——admin-entries 四种形状（缺失 / 畸形 / 目标不在列表 /
  无 canCreate）：企业后台与创作者中心回落系统浏览器、新建企业空间入口隐藏。
- S09：AMN-15——退出 Polo 登录触发生产 `revokeAdminConsoleSessions`：双端吊销
  （stub 记录两个 `x-logout-client`）+ 分区存储清空。
- S10：持久化扫描——profile 目录内不出现任何签票串（只报计数）。

## 已知边界

- 入口点击在 Radix 菜单上偶发被真实输入竞态吞掉（poo259 同款）：入口驱动带
  有界重试。
- macOS 探针 / Windows、Linux 实测 / 预发（staging）联调不在本 harness 范围，
  留验收阶段。
