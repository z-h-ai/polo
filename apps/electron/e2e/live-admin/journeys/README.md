# journeys/skill-import.ts — 技能导入界面旅程（POL-326）

技能导入七条界面场景（六条外部场景编号）在隔离客户端上的执行脚本。只引用上游卡
POO-307 的 `../cdp.ts` 与 `../launch.ts`（不改它们）与仓库已有的 `fflate`；不改任何
产品代码。Plan：`.task/scope/poo-303-release-acceptance/plans/pol-326.md` 第 4.2 节。

## 子命令

| 子命令 | 参数 | 做什么 | 退出码 |
|---|---|---|---|
| `prepare` | `--evidence-dir <E>/external`（必填）；`--fixtures-dir <目录>`（可选）；`--admin-url <地址>` 或 `--max-archive-bytes <整数>` 二选一 | 给地址：企业账号登录预发、读限额接口；给整数：离线。生成五个夹具并写 `fixtures.json`（限额、期望超限提示原文、每个夹具的 sha256） | 0 成功，1 失败，2 用法 |
| `dialog-probe` | `--instance <N>`（必填） | 放行检查：写应答文件，经 CDP 调 `window.electronAPI.openFileDialog()`，10 秒内返回应答路径为通过 | 0 通过；1 且错误码 `DIALOG_HOOK_INEFFECTIVE` |
| `run` | `--account enterprise\|personal`（必填）；`--instance <N>`（必填）；`--evidence-dir <E>/external`（必填）；`--fixtures-dir`（可选）；`--resources <资源登记文件>`（可选，缺省认环境变量 `POLO_ACCEPTANCE_RESOURCES_FILE`，再缺省 `~/.config/polo-admin/acceptance/acceptance-resources.json`，与 Plan「缺省同服务端」对齐；夹具目录缺省认环境变量 `POLO_ACCEPTANCE_FIXTURES_DIR`） | 执行该账号名下的用例，逐场景写 `<场景编号>/result.json` 与截图（同账号重跑替换既有条目，另一账号追加） | 0 该账号名下全过；1 有未过或阻塞；2 用法 |
| `conclude` | `--evidence-dir <E>/external`（必填） | 读全部 `result.json`，按「场景×账号」核对完整性（RAC-D1-05 两份，其余单份），写 `<E>/external-conclusions.json`；只删五个夹具文件再 rmdir | 0 写出；1 缺任何「场景×账号」的结果（`CONCLUSIONS_INCOMPLETE`）；2 用法 |

## 用法示例

```sh
C=/Users/wow/project/z-h-ai/polo-dir/POL-326/feat/journey-skill-import
E=/path/to/evidence-root

# 放行检查（假服务实例）：
cd "$C" && bun apps/electron/e2e/live-admin/journeys/skill-import.ts dialog-probe --instance 931

# 夹具（离线；上线用 --admin-url https://staging.admin.z-h-ai.com 现读限额）：
bun apps/electron/e2e/live-admin/journeys/skill-import.ts prepare --evidence-dir "$E/external" --max-archive-bytes 52428800

# 界面场景（先 launch.ts 起实例、login.ts 登录）：
bun apps/electron/e2e/live-admin/journeys/skill-import.ts run --account enterprise --instance 931 --evidence-dir "$E/external"
bun apps/electron/e2e/live-admin/journeys/skill-import.ts run --account personal  --instance 932 --evidence-dir "$E/external"

# 汇总：
bun apps/electron/e2e/live-admin/journeys/skill-import.ts conclude --evidence-dir "$E/external"
```

## 对话框应答文件

原生文件对话框在主进程，`launch.ts` 的包装入口（POO-307 追加段）改写了
`electron.dialog.showOpenDialog`：每次调用读 `<实例目录>/run/open-dialog-answer.json`
（形状 `{"filePaths": ["…"]}`，每次调用时才读，一个实例里可以连续换），并在
`<实例目录>/run/open-dialog-calls.jsonl` 逐行记录 `{at, scripted, properties}`。
文件不存在或形状不对就走真实对话框。

`run` 每次导入前写应答文件、记调用日志行数；导入后核对日志恰好多一行且 `scripted`
为 true，否则报 `DIALOG_NOT_REACHED`——这是「界面真的走到了文件对话框」的证据。
导入这一步结束（无论成否）就删掉应答文件，本实例后续被调起的真实对话框不会被它误应答。

## 副作用与注意

- 证据目录与夹具目录都必须在客户端工作树之外（`assertOutsideRepo`）。
- 夹具缺省放在 `$(POLO_LIVE_ADMIN_BASE 或系统临时目录/polo-ai-e2e)/fixtures/<本轮记号>/`；
  `conclude` 只删五个夹具文件再 rmdir（不递归强删，目录里有别的文件时保留现场），
  证据里只留清单（fixtures.json 的 sha256）。
- `run` 开始时核对会话 `admin_url` 主机名是 `staging.admin.z-h-ai.com`，否则
  `ADMIN_URL_NOT_STAGING` 退出 1——假服务实例只能跑 `dialog-probe`。
- `run` 在场景循环前做前置核对（审查 P6）：资源登记文件读不到或缺
  `skillImport.projects` 里本账号需要的键 → `RESOURCES_MISSING`；夹具（目录或
  fixtures.json）备不齐 → `FIXTURES_MISSING` / `FIXTURE_MISSING`。都是退出 1、
  不进循环、不逐场景记产品失败。
- `run` 写 `result.json` 按「场景+账号」落盘：同账号重跑替换该账号既有条目，
  另一账号的条目保留并在其后追加。
- 任何一步失败：截图 `failed-<步骤名>.png` 到该场景目录，本场景记未过，继续跑同账号
  名下的后续用例。
- 落盘文字先过 `redactSecrets`；CDP 求值表达式里不出现密码（本脚本不接触凭据，唯一
  例外是 `prepare --admin-url` 的预发登录，密码与令牌只进 `registerSecret`）；
  对预发的 fetch 一律不跟随重定向。
- `conclude` 对未过的场景写齐 `category: product`、`origin: pre_existing`、
  `blocking: true`；是否改成 `blocked`、`infrastructure` 由验收 Agent 按错误码清单
  （启动登录类、`ADMIN_URL_NOT_STAGING`、`SCREEN_UNEXPECTED`、`SKILLS_NAV_NOT_FOUND`、
  `DIALOG_NOT_REACHED`、`DIALOG_HOOK_INEFFECTIVE`、服务端 `pskill_storage_unavailable`）
  手工判，脚本不自动改。

## 错误码

| 码 | 含义 | 阻塞类 |
|---|---|---|
| `RESOURCES_MISSING` | 资源登记文件读不到、不是 JSON 或缺本账号需要的 `skillImport.projects` 键（循环前早退） | 是（环境） |
| `FIXTURES_MISSING` | 夹具备不齐：没有 fixtures.json（且该账号有用例依赖其内容）、没有可用的夹具目录、或夹具目录不存在（循环前早退） | 是（环境） |
| `FIXTURE_MISSING` | 夹具目录里缺本账号需要的夹具文件（循环前早退） | 是（环境） |
| `PROJECT_ID_MISSING` | 资源登记文件里没有目标项目编号 | 是（环境） |
| `LIMITS_SOURCE_NOT_STAGING` | fixtures.json 的 `source` 不是 staging（限额不是现读自预发接口），RAC-D1-07 直接判未过 | 是（环境） |
| `DIALOG_HOOK_INEFFECTIVE` | 主进程改写 showOpenDialog 无效，界面场景全走不了 | 是 |
| `DIALOG_NOT_REACHED` | 导入没走到文件对话框（调用日志没有新增 scripted 行） | 是 |
| `SCREEN_UNEXPECTED` | 没等到主页或空间选择界面 | 是 |
| `SKILLS_NAV_NOT_FOUND` | 侧栏里没有「技能」按钮 | 是 |
| `ADMIN_URL_NOT_STAGING` | 会话地址不是预发 | 是 |
| `NO_CASES_FOR_ACCOUNT` / `CASES_INVALID` | 用例文件里没有该账号的用例 / 用例文件不合规 | 是（环境） |
| `CONFLICT_DIALOG_MISSING` / `CONFLICT_TEXT_MISMATCH` | 改名对话框没出现 / 文案不符 | 否 |
| `RETRY_TOAST_MISSING` / `ROW_NOT_FOUND` / `TOAST_TEXT_MISMATCH` | 重试没成功提示 / 行没出现 / 提示文字不符 | 否 |
| `COUNT_NOT_ZERO_TO_ONE` | RAC-D1-01 的计数不是由 0 变 1 | 否 |
| `IMPORT_TIMEOUT` / `STEP_TIMEOUT` | 90 秒没等到提示或对话框 / CDP 等待超时 | 否 |
| `LIMITS_MISMATCH` | 超限提示里的上限与接口限额格式化结果不一致 | 否 |
| `UNEXPECTED_NEW_ROW` | 超限导入后列表多了行 | 否 |

前置类错误码（资源、夹具、地址、账号文件、启动登录类）全部属「环境/阻塞」：
run 在循环前早退或按 Plan 的阻塞清单由验收 Agent 改 `blocked`、`infrastructure`。

## 测试

```sh
bun test apps/electron/e2e/live-admin/journeys/skill-import.test.ts
```

不起客户端（conclude 与 run 的早退用例走子进程，配假会话文件）；覆盖提示三档格式、
超限原文、conclude 汇总规则、场景×账号完整性、同账号重跑替换、限额来源须 staging、
RAC-D1-01 计数判据、夹具删除、run 循环前早退、用例文件校验与 launch.ts 追加段的
源码检查。

---

# journeys/project-files.ts — 项目文件界面旅程（POL-327）

项目文件三条界面场景（RAC-D2-01、RAC-D2-05、RAC-D2-03 的界面部分）在隔离客户端上的
执行脚本。只引用上游卡 POO-307 与旅程一就位的 `../cdp.ts` 与 `../launch.ts`（不改它们，
上传对话框的应答机制同旅程一）；不改任何产品代码。Plan：
`.task/scope/poo-303-release-acceptance/plans/pol-327.md` 第 5 节。

## 子命令

| 子命令 | 参数 | 做什么 | 退出码 |
|---|---|---|---|
| `prepare` | `--evidence-dir <E>/external`（必填）；`--fixtures-dir <目录>`（可选，缺省 `$(POLO_LIVE_ADMIN_BASE 或系统临时目录/polo-ai-e2e)/fixtures/<记号>/`）；`--stamp <记号>`（可选，缺省当前 UTC 时间戳，显式给时按运行编号同一规则校验） | 不联网。生成两个文本夹具（`acc-pf-ui-ent-<记号>.txt`、`acc-pf-ui-personal-<记号>.txt`，内容是一行中文藏检索词再垫到几百字节），写 `fixtures.json`（记号、每个夹具的名字、路径、sha256） | 0 成功，1 失败，2 用法 |
| `run` | `--account enterprise\|personal`（必填）；`--instance <N>`（必填）；`--evidence-dir <E>/external`（必填）；`--resources <资源登记文件>`（可选，缺省认环境变量 `POLO_ACCEPTANCE_RESOURCES_FILE`，再缺省 `~/.config/polo-admin/acceptance/acceptance-resources.json`） | 执行该账号名下 `via` 为 `run` 的用例：导航到项目文件页 → 对话框上传 → 每 20 秒重新加载等行走到已索引（最多 180 秒）→ 搜索框输入去扩展名的文件名核对恰好一行；逐场景写 `<场景编号>/result.json` 与截图 | 0 全过；1 有未过或阻塞；2 用法 |
| `fault-observe` | `--instance <N>`（必填）；`--evidence-dir <WF>`（必填，仓库外）；`--state <WF>/e2e-state.json`（必填，上游卡取证脚本写的状态文件） | 在「索引故障验收」项目的文件页找到制造期间上传的那个文件，核对失败徽标与菜单里的重试入口（10 秒），截图，Esc 关菜单再截一张。不上传、不点重试。写 `<WF>/fault-observe/result.json` | 0 通过；1 未过；2 用法 |
| `conclude` | `--evidence-dir <E>/external`（必填） | 读 `run` 的全部结果（RAC-D2-01、RAC-D2-05），写 `<E>/external/ui-conclusions.json`；删夹具目录（只删 fixtures.json 登记的夹具文件再 rmdir，目录里有别的文件时保留现场） | 0 写出；1 缺结果（`CONCLUSIONS_INCOMPLETE`）；2 用法 |

## 用法示例

```sh
C=/Users/wow/project/z-h-ai/polo-dir/POL-327/feat/journey-project-files
E=/path/to/evidence-root
WF=/path/to/fault-window-root

# 夹具（离线；记号用运行编号）：
cd "$C" && bun apps/electron/e2e/live-admin/journeys/project-files.ts prepare --evidence-dir "$E/external" --stamp "$RUN"

# 界面场景（先 launch.ts 起实例、login.ts 登录）：
bun apps/electron/e2e/live-admin/journeys/project-files.ts run --account enterprise --instance 941 --evidence-dir "$E/external"
bun apps/electron/e2e/live-admin/journeys/project-files.ts run --account personal  --instance 942 --evidence-dir "$E/external"

# 故障窗口内的界面观察（丙步，在乙的 fault 之后、丁的 restore 之前）：
bun apps/electron/e2e/live-admin/journeys/project-files.ts fault-observe --instance 943 --evidence-dir "$WF" --state "$WF/e2e-state.json"

# 汇总：
bun apps/electron/e2e/live-admin/journeys/project-files.ts conclude --evidence-dir "$E/external"
```

## 导航、上传与判据

- `openFilesView`：30 秒内等主页或空间选择界面（空间选择就点对应 `data-space-kind`
  的条目再确认）；60 秒内点 `[data-product-space-id="<项目编号>"]` 的项目卡片（属性名
  叫空间，值是项目编号，来自资源登记文件的 `projectFiles.projects`）；60 秒内点
  `pc-tab-files`；30 秒内等 `pc-library`（先出现 `pc-library-blocked` 就报
  `LIBRARY_BLOCKED`，30 秒没出现面板就报 `LIBRARY_NOT_FOUND`）；企业空间在 `run` 里再
  等 60 秒 `pc-upload-button` 可点（索引库就绪前它带 disabled），个人空间不等；
  `fault-observe` 不上传，跳过这个等待——只读一次按钮可点状态记进 result.json 的
  `upload_button_enabled`（标准输出与结果文件都带），索引库未就绪也继续走它自己的判据。
- `uploadViaDialog`（六步，与旅程一同一套对话框应答机制）：等提示清空 12 秒（仍有
  残留就以 `TOAST_NOT_CLEARED` 失败，为免把上一条提示误读成本次结果）→ 写
  `<实例目录>/run/open-dialog-answer.json` 并记调用日志行数 → 点 `pc-upload-button`
  （列表为空时点 `pc-empty-upload`）等 `pc-upload-dialog` → 点 `pc-upload-pick-smart`
  等 `pc-upload-file-summary`、读 `pc-upload-size` 文字 → 核对调用日志恰好多一行且
  `scripted` 为 true（否则 `DIALOG_NOT_REACHED`）→ 点 `pc-upload-submit`，90 秒内每
  200 毫秒看提示，出现立刻截图；超时报 `UPLOAD_TOAST_MISSING`。应答文件用完即删。
- `run` 判据（RAC-D2-01/05）：提示类型 success、文字「文件已上传」；行出现过；
  `data-processing` 最终是 indexed（每 20 秒 `reloadFilesView` 再读，最多 180 秒，
  中途 failed/unsupported 提前终止）；往 `pc-search` 输入去掉扩展名的文件名，等 3 秒，
  `pc-list` 里恰好一行且是这个文件、没有 `pc-empty-filtered`。文件库搜索框按名称匹配，
  是产品现状；内容可搜由运行器检查证明，外部结论如实写「搜索框按名称命中」。
- `fault-observe` 判据（RAC-D2-03）：项目编号与文件名取自状态文件的 `assets.A.projectId`
  与 `assets.A.name`；行还是 processing 时每 20 秒重新加载，最多 3 分钟；核对行存在、
  `data-processing` 是 failed、徽标文字「处理失败，可重试」；点 `pc-asset-menu-<资产>`
  后 10 秒内等 `pc-asset-action-index-retry-<资产>`，文字「重试索引」；Esc 关菜单。
  `retry_clicked` 恒为 false；`upload_button_enabled` 是导航时读到的按钮可点状态
  （仅记录，不参与判据）。

## 副作用与注意

- 证据目录与夹具目录都必须在客户端工作树之外（`assertOutsideRepo`）。
- 界面续跑（同轮证据目录再来一遍）之前必须重跑 `prepare` 并换记号（`--stamp` 给新
  值或省略它用当前时间戳）：夹具名带记号，记号不变时同名资产与上一轮并存，搜索
  「恰好一行」的判据必失败。conclude 会删掉本轮夹具目录，重跑 prepare 本来就要做。
- `run` 与 `fault-observe` 开始时核对会话 `admin_url`：主机名是 `staging.admin.z-h-ai.com`
  放行；`--fake-admin` 起的实例（`admin_url_source` 为 `fake-admin`）只放行回环主机名
  （127.0.0.1、localhost、[::1]），负向冒烟要能连上主窗口走到屏幕识别；其余
  `ADMIN_URL_NOT_STAGING` 退出 1。
- `run` 在场景循环前做前置核对：资源登记文件读不到或缺 `projectFiles.projects` 里本账号
  需要的键 → `RESOURCES_MISSING`；没有 fixtures.json → `FIXTURES_MISSING`；夹具文件缺
  → `FIXTURE_MISSING`。都是退出 1、不进循环、不逐场景记产品失败。
- 任何一步失败：截图到该场景目录（`failed-<步骤名>.png`），本场景记未过，继续跑同账号
  名下的后续用例。
- 落盘文字先过 `redactSecrets`；CDP 求值表达式里不出现密码（本脚本不接触凭据）。
- `conclude` 对未过的场景写齐 `category: product`、`origin: pre_existing`、
  `blocking: true`；是否改成 `blocked`、`infrastructure` 由验收 Agent 按错误码清单
  （`ADMIN_URL_NOT_STAGING`、`SCREEN_UNEXPECTED`、`PROJECT_CARD_NOT_FOUND`、
  `FILES_TAB_NOT_FOUND`、`LIBRARY_BLOCKED`、`LIBRARY_NOT_FOUND`、`STATE_MISSING`、
  `DIALOG_NOT_REACHED`、`DIALOG_HOOK_INEFFECTIVE`，服务端 `pc_feature_disabled`、
  `pc_library_not_ready`，以及上游启动与登录类）手工判，脚本不自动改。
  `LIBRARY_NOT_FOUND` 与 `STATE_MISSING` 是环境条件（库未就绪没出文件面板 / 状态文件
  缺 `assets.A` 的键），`fault-observe` 与 `run` 都可能产生，与服务端
  `BLOCKING_UI_ERROR_CODES` 同步。

## 错误码

| 码 | 含义 | 阻塞类 |
|---|---|---|
| `RESOURCES_MISSING` | 资源登记文件读不到、不是 JSON 或缺本账号需要的 `projectFiles.projects` 键（循环前早退） | 是（环境） |
| `FIXTURES_MISSING` / `FIXTURE_MISSING` | fixtures.json 缺，或夹具目录里缺文件（循环前早退） | 是（环境） |
| `PROJECT_ID_MISSING` | 资源登记文件里没有目标项目编号 | 是（环境） |
| `STATE_MISSING` | fault-observe 的状态文件缺 `assets.A` 的键 | 是（环境） |
| `ADMIN_URL_NOT_STAGING` | 会话地址既不是预发也不是假服务实例 | 是 |
| `SCREEN_UNEXPECTED` | 没等到主页或空间选择界面 | 是 |
| `PROJECT_CARD_NOT_FOUND` | 主页上没有目标项目的卡片 | 是 |
| `FILES_TAB_NOT_FOUND` | 项目会话头部没有「文件」页签 | 是 |
| `LIBRARY_BLOCKED` | 文件面板显示被拦截（pc-library-blocked） | 是 |
| `LIBRARY_NOT_FOUND` | 30 秒内没有出现文件列表面板（pc-library） | 是 |
| `DIALOG_NOT_REACHED` | 上传没走到文件对话框（调用日志没有新增 scripted 行） | 是 |
| `UPLOAD_BUTTON_NOT_ENABLED` | 企业空间的上传按钮 60 秒内没变为可点（索引库可能未就绪；只属于 run 用例，fault-observe 已跳过该等待） | 否（按产品失败处理，由验收 Agent 结合服务端 setup 的库状态判环境还是产品） |
| `UPLOAD_TOAST_MISSING` / `TOAST_TYPE_MISMATCH` / `TOAST_TEXT_MISMATCH` | 90 秒没等到提示 / 提示类型或文字不符 | 否 |
| `TOAST_NOT_CLEARED` | 等待清空 12 秒后仍有上一条提示残留，为免误读直接判未过 | 否 |
| `INDEXED_TIMEOUT` / `PROCESSING_FAILED` / `PROCESSING_UNSUPPORTED` / `ROW_NOT_FOUND` | 180 秒没走到 indexed / 行走到 failed / unsupported / 行没出现 | 否 |
| `SEARCH_EMPTY_FILTERED` / `SEARCH_ROWS_UNEXPECTED` / `SEARCH_ROW_MISMATCH` | 搜索后是空态 / 行数不是 1 / 那一行不是本文件 | 否 |
| `PROCESSING_NOT_EXPECTED` / `BADGE_TEXT_MISMATCH` / `RETRY_ITEM_TEXT_MISMATCH` | fault-observe：行没走到 failed / 徽标或重试项文字不符 | 否 |
| `NO_CASES_FOR_ACCOUNT` / `CASES_INVALID` / `SESSION_NOT_RUNNING` / `SESSION_CORRUPT` | 用例、会话类前置问题 | 是（环境） |

## 测试

```sh
bun test apps/electron/e2e/live-admin/journeys/project-files.test.ts
```

不起客户端（prepare、conclude 与 run 的早退用例走子进程，假会话文件不出网）；覆盖
用例文件三条元数据与场景编号、run 只挑 via=run、conclude 汇总四键规则、fault-observe
判据在状态文件与页面读数上的四种组合、夹具内容与记号、run 循环前早退（含 fake-admin
实例放行地址核对）、夹具删除。
