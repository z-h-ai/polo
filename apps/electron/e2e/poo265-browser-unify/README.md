# POO-265 unified-browser E2E harness（骨架，H0）

统一浏览器（POO-265）的 E2E harness：生产 `BrowserPaneManager`、生产 `RightSidebarPane` 与
`useSidebarBrowserSync` / `open-browser-link` 在真实 Electron 里运行，只隔离账号 / 空间 /
会话与 IPC 传输（夹具会话 `sess-a`、夹具空间 `ws-a`、本地 http 夹具服务、临时工作区）。
**不含登录后的生产后端，不含真实 AI provider；不向产品安装任何夹具内容。**

## 运行

从仓库根：

```sh
bun apps/electron/e2e/poo265-browser-unify/run.mjs
```

退出码 0 = 注册表里 `status:'implemented'` 的场景全部通过。长命令建议包一层超时：

```sh
perl -e 'alarm 900; exec @ARGV' bun apps/electron/e2e/poo265-browser-unify/run.mjs
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `POO265_BUILD_DIR` | `/tmp/poo265-browser-unify` | 构建与运行产物目录（不进工作树） |
| `POO265_EVIDENCE_DIR` | `<build>/evidence` | 证据目录：`runtime.json`、截图 PNG + `.capture.json`、场景证据 JSON |
| `POO265_SOURCE_REF` | `git rev-parse HEAD` | 记录进证据的源码 ref |
| `POO265_SCENARIOS` | 注册表里全部 `implemented` | 逗号分隔的场景 id，如 `SMOKE-01,BROWSER-01` |

构建按源码指纹（HEAD + 工作树改动清单 `git status --porcelain` 的摘要）失效：换了提交或
改动文件集合变化就整体重建。构建完成后会扫描
全部产物，出现 `/polo-dir/dev/` 路径即失败——`@polo-ai/shared` / `@polo-ai/ui` /
`@polo-ai/server-core` 必须别名到本工作树源码（仓库根 `node_modules` 是指向 dev 工作树的软链，
`@polo-ai/shared` 三个不按 `src/` 布局的子路径用精确别名：`interceptor` →
`interceptor-common.ts`、`agent/modes` → `agent/mode-types.ts`、`admin/authorization` →
`authorization-failure.ts`）。

## 覆盖范围（骨架，H0）

- 窗口 1440×900（`frame:false + useContentSize`，DPR 强制 1，与 poo159 相同；页面实际视口与
  DPR 随显示器而定——抓取机上是 1440×841 / DPR 2——记录进证据而不作断言）。
- 生产 OPEN_REQUESTED 呈现路径：宿主页点链接 → `openBrowserLink`（create + focus + navigate）
  → Main `requestSidebarOpen` → 渲染端 `useSidebarBrowserSync` 嵌入右栏。
- 右栏浏览器区域出现 / 加载完成、隐藏与显示后 webContents id 与页面状态保留、生产
  `requestDestroy` 关闭、截图（宿主与浏览器页各自 `capturePage`，不合成）。
- 夹具服务请求计数（含 `/remote/leak.png` 白名单外远程图片）。

## 未覆盖范围

- 登录后的生产后端、真实 AI provider、远端 workspace / 远端浏览器能力。
- 画布（无 canvas 组件挂载）、文件标签页（`polo-file:` 协议未装）、独立窗口形态、
  助手标签页与浮层——随对应单元扩展宿主页与 ctx 后加入。
- 多标签、遮挡让位、快捷键、右键菜单、查找、缩放、文案——见下表对应单元。

## 场景 → 实现单元 → 状态

| 场景 | 说明 | 实现单元 | 状态 |
|---|---|---|---|
| SMOKE-01 | 骨架冒烟：OPEN_REQUESTED 开网页标签 → 右栏 → 截图 → 隐藏/显示状态保留 → 关闭 | H0 | implemented |
| BROWSER-01 | 对话里点第 2 个链接：新标签页、原标签页不变、同链接只切换 | U4b（主进程部分 U2） | defined |
| BROWSER-02 | 点 HTML 文件：文件标签页、同目录 css、页内链接、白名单外远程图片不加载 | U8 | defined |
| BROWSER-03 | 右栏为空时无浏览器入口（对话头部与输入框） | U4b（DOM 部分 U4a） | defined |
| BROWSER-04 | 头部 🌐 出现 / 收起 / 展开 / 点对话自动展开 | U4b（DOM 部分 U4a） | defined |
| BROWSER-05 | 关标签页、「＋」、关最后一个关右栏、⌘⇧T 恢复 | U4b（快捷键部分 U7） | defined |
| BROWSER-06 | 弹出独立窗口：标签页搬移、右栏收起、胶囊、关闭窗口回右栏且表单值不丢 | U6 | defined |
| BROWSER-07 | 助手操作：徽标 / 描边 / 禁点 / 胶囊、用户标签页不受影响、接管与交还 | U3b / U4a（隔离 U1b、门控 U3a） | defined |
| BROWSER-08 | 窗口 <768px 自动独立窗口，拉宽自动收回（主窗口保持焦点） | U6 | defined |
| BROWSER-09 | 画布标签页、无「画布 \| 浏览器」切换条、固定仍可用 | U5 | defined |
| BROWSER-10 | 右键菜单、⌘F、缩放（右栏与独立窗口） | U7 | defined |
| BROWSER-11 | 敏感浏览器操作确认卡回归 | U9 | defined |
| BROWSER-12 | POO-198 遮挡回归（多标签） | U4b | defined |
| BROWSER-13 | 旧文案清理（界面与 toast） | U9 | defined |

`status:'defined'` 的文件在 `scenarios/BROWSER-*.ts`，由实现单元改成 `implemented` 并补
`run(ctx)`；场景 ctx 契约见 `scenarios/types.ts`（后续单元只扩不改）。默认只跑
`implemented`；指定 `POO265_SCENARIOS=BROWSER-xx` 会运行占位并失败退出（明确提示未实现）。

## 目录

```
run.mjs               入口：build → spawn Electron（退出码 = 失败场景数 ? 1 : 0）
build.mjs             构建宿主页、生产渲染端页面（canvas-popout / browser-toolbar / browser-empty-state）、
                      夹具 preload、生产 toolbar preload、harness main、夹具页与画布包；指纹失效 + dev 路径泄漏检查
preload.ts            夹具 preload（browserPane 桥 + canned electronAPI stubs）
main.ts               harness 主进程：1440×900 窗口、夹具 http 服务、夹具会话/工作区、场景注册表、证据、收尾
pages/host.html|tsx   宿主页：生产 RightSidebarPane + 最小对话区（链接列 + 输入框）
scenarios/            注册表（index.ts）、ctx 类型（types.ts）、SMOKE-01（smoke.ts）、BROWSER-01~13 占位
fixtures/             local-html（含白名单外远程图片 /remote/leak.png）、links/form/find/occlusion 页、canvas-bundle
probes/               P1~P5 探针（脚本与 site 夹具原样拷入、日志不入库；各自 README 写运行方式）
```

## 后续单元接入提示

- 宿主页当前只挂了浏览器槽位：U5 要把画布桥（`GenUiCanvasBridge` / canvas 原子）加回宿主页并
  给 preload 补 `canvasPane` 桥；U8 要在工作区根放文件夹具并装 `polo-file:` 协议。
- ctx 已含 `host / manager / fixtureServer / workspace / session / workspaceId / evidence /
  capture / check`；需要新能力（如 CDP、网络拦截桩）时在 `types.ts` 上扩展成员，不改旧成员。
- 夹具服务按路径计数：BROWSER-02 断言白名单外资源零命中时用 `fixtureServer.hits('/remote/leak.png')`。
