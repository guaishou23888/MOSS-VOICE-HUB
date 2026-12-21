# moss-voice-hub

专用手机上的个人语音中枢：喊一声唤醒，随时对话；复杂任务委派给个人 Agent 执行，结果用语音回报。

## 它是什么

- **专用机 App（Android）**：离线唤醒词（sherpa-onnx KWS）+ 前台服务，息屏待命；唤醒后进入 MOSS-Live-1.0 全双工实时语音对话（边听边说、可打断）。
- **Hub 中枢（服务端）**：保管全部 API Key（App 与网页端永不持 Key）；WebSocket 中转 MOSS-Live 协议；委派通道把任务转给执行层；多模型路由器按任务难度分派模型并记账。
- **执行层（个人 Agent）**：接到委派后调用机主的其他手机/电脑终端、已连接的社媒与账号干活，结果回传对话语音播报。

## 架构

```
你说话 ──► App 唤醒词命中 ──► MOSS-Live（全双工对话、打断）
                                  │  agent_task(objective)   ← 只传文本
                                  ▼
                             Hub（Key 保管 / 协议中转 / 模型路由）
                                  │
                                  ▼
                             个人 Agent（决策：立即做 / 后台做 / 定时做）
                                  │  调用
                                  ▼
                    设备终端 · 社媒 · 账号 · 业务自动化
                                  │  结果文本（短摘要）
                                  ▼
                             MOSS 用语音报你
```

设计要点（借鉴 dsh-moss-live 的薄封装思路）：

- 前台只注册两个工具：`agent_task(objective)` 转发一条请求、`agent_tasks()` 汇报在跑/已完成的任务。工具面越小，误派越少。
- MOSS 工具窗口约 120 秒：超时任务先回一句"在办了"，结果稍后以评论形式注入对话播报，不阻塞聊天。
- 模型路由分档：闲聊与简单问答由前台/便宜模型处理；摘要、分类等轻任务走低价模型；需要工具、设备、账号与判断的任务才交给个人 Agent。每次调用记入用量日志，花销可查。
- 安全边界：花钱必须机主批准；敏感操作（对外发送等）超授权范围时回到聊天确认；语音指令不作为身份凭证。

## 目录

- `hub/` — 服务端中枢（中转 + 委派队列桥 + 模型路由器）与网页调试客户端
- `app/` — Android 专用机 App（唤醒词 + 前台服务 + 原生对话）
- `docs/` — 架构与协议笔记

## 参考项目

- [OpenMOSS/MOSS-Live](https://github.com/OpenMOSS/MOSS-Live) — 官方开源与 Pi 委派适配，协议权威来源
- [HudsonHuang/dsh-moss-live](https://github.com/HudsonHuang/dsh-moss-live) — MOSS 前台 + 后台 subagent 执行 + 语音回报的同构实现，薄封装与双工具设计的主要借鉴
- [caoruidong-1979/openclaw-moss-live](https://github.com/caoruidong-1979/openclaw-moss-live) — MOSS-Live 作为 realtime provider 接入 Agent 框架（tool calls / barge-in 处理）
- [vericle/heyclaw](https://github.com/vericle/heyclaw) — 本地唤醒词 + MCP 工具层的组织方式

市面上没有一个现成项目同时覆盖「安卓专用机 + 离线唤醒 + MOSS-Live + 个人 Agent 委派 + 多模型路由 + 社媒/设备执行」，故自建本仓库，站在以上项目的肩膀上。

## 状态

开发中。Hub（中转 + 委派通道 + 多模型路由器）已完成；Android App v0.2.2（P0 原生直达，16KB 对齐 + KWS 模型 assets 直载修复闪退）（语音打电话/发短信/闹钟/提醒/打开 App/手电筒/音量/查电量，发送类先语音确认），Hub 31 项测试全绿，APK 已构建，待真机联调。贾维斯化路线见 docs/jarvis-roadmap.md。## 下载成果

- **APK（v0.2.2 debug，39MB）**：见 [Releases](https://github.com/guaishou23888/MOSS-VOICE-HUB/releases) 页面下载 `moss-voice-v0.2.2-debug.apk`，SHA256 `bbc4c2fb108c3f6e9332467aeb8313d1855adf25093b89506dcee3524899b24d`。APK 已内置 KWS 模型与 sherpa-onnx 库，装上即可用（需自建 Hub 中转并填地址/令牌，见 app/README.md）。
- **源码构建**：KWS 模型 .onnx、sherpa-onnx AAR、Gradle wrapper jar 等大二进制不进 Git 历史，获取与构建方式见 app/README.md 与 app/build.sh。
