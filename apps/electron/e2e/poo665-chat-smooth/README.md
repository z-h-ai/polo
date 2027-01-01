# poo665-chat-smooth journey

聊得顺（POO-665）全链旅程：连发合并、先做再说兜底链、图片/文件收发、引用带原文。

## 形态（沿用 poo664 的记录偏差）

bun 直接跑 `main.ts`（无 Electron 构建）：REAL MessagingGateway（owner gate →
合并层 → 富化层 → 前台 seam → sendToSession 管线 → renderer → fan-out）+
REAL FeishuChannelOrchestrator（BridgedAdapter 带 sendFile 与媒体端口）+
REAL 前台协调器（兜底链/问句补充/'session' 落地）。judge 是脚本化 complete
端口（零真实模型调用）。与 poo578 Electron 食谱的偏差与 poo664 相同：断言
面全部在网关/会话/CLI 层，GUI 不参与。

## 运行

```bash
bun apps/electron/e2e/poo665-chat-smooth/run.mjs
```

证据：`/tmp/poo665-chat-smooth/evidence/results.json`（可用
`POO665_BUILD_DIR` / `POO665_EVIDENCE_DIR` 改道）。

## 场景 → 断言

| 场景 | 断言 |
|---|---|
| CHAT-01 | 普通话零问句直接开工；回复带来源行 |
| CHAT-02 | 纠正 → B 项目新会话带前情 + 原会话「已转到」+ ack |
| CHAT-03 | 图＋字 ONE 批（messageIds=2）、下载恰一次、一条含附件消息 |
| CHAT-04 | 只图 → 配对窗后单独落地 + 归档回执送达 |
| CHAT-05 | sendMessage 第 3/4 参非空（附件进会话） |
| CHAT-06 | deliverChatFileToSession → sendFile → 假 CLI `--file ./报告.xlsx` + sha256 |
| CHAT-07 | 语音一句如实说明、无派发；连发只回一句 |
| CHAT-08 | 引用出站 → mget 被调 + 首行「引用了：」+ 续原会话 |
| CHAT-09 | 引用自己的图 → 下载两次；quote 角色不归档 |
| CHAT-10 | 旧问句＋补话 → 合并文本、问句清除、裸数字不劫持 |
| CHAT-11 | 窗外两句同会话 |
| MERGE | 斜杠直通（命令不进合并窗） |

合并窗口在旅程内缩为 silence 300ms / pair 5000ms（Plan P2：夹具 0.2s 轮询、
图与文 1~3s 浮动；默认值由单测钉住）。
