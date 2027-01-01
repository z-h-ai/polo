# 证据与回执约定

> 本文件固化 12-22~24 多个验收线已自然形成的做法，统一口径，避免每个会话自造一套。

## 1. 证据放哪

- 目录：`--evidence-dir` 指定；验收惯例 `/Users/wow/project/z-h-ai/polo-dir/.task/acceptance/<卡号>/<运行编号>/`（第 N 次尝试开新编号目录，失败轮保留不删——它们是预检/流程改进的证据）。
- 每轮产物：逐场景截图（文件名含场景 ID）、`result.json`（逐场景 verdict + 失败原因）、驱动脚本副本或路径。浏览器腿的证据必含 `browser.json`（由 journey 写入：入口起、入口收的回执——二进制 `binary`、版本 `version`、bundle id `bundle_id`、关闭方式 `close_via` 与耗时 `close_elapsed_ms`，不是 Chrome for Testing 这次验收不通过；入口拒绝或启动失败时由 journey 写入 `{rejected: true, code, message}`）。
- 真机类证据（横幅连拍、电源断言）同样进该目录，注明「真机」与在场人。
- 证据目录不在仓库工作树内；仓库里只留结论与指针。

## 2. REPORT.md 最小结构

1. **一句话结论**：VERDICT=pass/fail + 通过数（如 9/9）。
2. **预检记录**：九项逐项 PASS/AUTO-FIXED/BLOCKED（含 AUTO-FIXED 做了什么；首项 wow2-host＝执行位判定，detail 带 `host=wow2 …` 或 `host=local fallback=<原因>`——「为什么能起跑、为什么落在哪台机器」可追溯）。
3. **逐场景表**：ID｜结论｜证据文件｜一句话偏差。
4. **修复记录**：发现的高风险缺陷与修复提交号，修复后复验结论。
5. **已知偏差与 SKIP**：如实记（上游限制、staging 不具备项），不粉饰。

## 3. 回执字段（给卡与台账用）

- `verdict`：pass / fail / pass-with-notes
- `candidate`：被测树 commit + 构建产物标识（防「验的不是发的那棵树」）
- `scenarios`：`[{id, verdict, evidence}]`
- `preflight`：九项状态（首项 wow2-host 的 `host=local fallback=…` 即执行位兜底原因，照抄进回执不解读）
- `open_items`：遗留缺陷/未验项（同步开卡或进台账标红）

## 4. 大输出落盘纪律

- 测试门禁全量日志、长驱动输出：**结论 + 数字 + 失败用例清单 + 日志文件路径** 回传会话，全文落盘不进上下文。
- 预检脚本（`scripts/e2e-preflight.ts`，POO-494 起脚本化、POO-680 起九项含首项执行位）的逐项 JSON 结果写入 E2E 回执的 `preflight` 字段，四字段汇总行原样留存。
- 门禁/测试输出只回传四字段汇总（总结论 / 数字 / 失败清单 / 日志路径，如 `总结论=… | 泳道=… | 失败=… | 日志=…`），全量日志一律落盘不进上下文。
- 重复唤醒/等待期：不重跑同内容审计；事件驱动恢复（详见 token 优化线 spec 的 S2）。
- 截图矩阵只重拍受影响组件的状态集，不整套重出；确需全量出图时注明理由与张数。

## 5. 收官动作

- 验收回执贴卡（评论 + 结果写台账指针）；发现的缺陷开卡或并入遗留清单；临时实例/进程清场；证据目录在回执里留绝对路径。
