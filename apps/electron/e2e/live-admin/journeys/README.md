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
