# poo664-chat-feedback

POO-664「聊天有回应」journey：处理中表情（Typing/CrossMark）＋ 办砸说人话
＋「回『重试』」＋ 断线不装在线（reconnecting 行状态 + 恢复说明一次）。

## 与 poo578-conversation 的结构偏差（记录在案）

照 poo578 的纪律组织（run.mjs 入口 / 隔离 POLO_AI_CONFIG_DIR / 夹具 CLI 经
`POLO_TEST_LARK_CLI` 受缝注入 / results.json 证据 / 退出码=检查结果 / 红跑
不绿退），但 **不起 Electron 实例**：bun 直接运行 `main.ts`，在进程内组装
生产链路——真实 `MessagingGateway`（owner gate → 重试拦截 → 前台缝 →
sendToSession → renderer → 事件扇出）× 真实 `FeishuChannelOrchestrator`
（BridgedAdapter 挂真实 `createFeishuReactionFeedback` 表情面、行状态写、
恢复说明）× 真实 connector store（shared/storage）× 夹具 lark-cli。零模型
调用：「回合」由 harness 发真实 gateway SessionEvent。Electron 级旅程（真
registry/窗口胶水）留验收阶段执行。

## 运行

```bash
cd apps/electron/e2e/poo664-chat-feedback
POO664_BUILD_DIR=/tmp/poo664-chat-feedback/build \
POO664_EVIDENCE_DIR=/tmp/poo664-chat-feedback/evidence \
bun run.mjs
```

## 断言点（results.json 的 checks）

- boot：残留 `reconnecting` 行被启动路径覆盖为 ready，恢复说明零条。
- FEED-01：一条入站 → 一条 `Typing` create；回复送达后 delete 出现，
  且 send 行严格先于 delete 行（撤表情在回复之后）。
- FEED-02：连发三条 → 三条 create；一次 complete → 三条（缓存 rid）一起撤。
- FEED-10：`/help` 与陌生人文本全程零 reactions 行；前台问句发出后
  delete 已出现（问句即回应）。
- FEED-06/07/08：consume mode `transient` 两次 → 行
  ready→reconnecting→ready→reconnecting→ready；恢复说明（i18n
  `messaging.feedback.recovered`）恰好一条——10 分钟冷却不连发。
