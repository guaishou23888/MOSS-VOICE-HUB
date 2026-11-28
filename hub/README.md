# MOSS-Live 手机语音对话（moss-live-phone）

用 MOSS-Live-1.0 在手机上做实时语音对话（边听边说、可打断）：**Node.js 中转服务保管 API Key 并透明转发 WebSocket，手机浏览器打开网页即可对话。**

架构一句话：手机网页（采集/播放/字幕） ⇄ 本项目中转（Key 只在这里） ⇄ `wss://api.mosi.cn/v1/realtime?model=moss-live-1.0`——官方明确要求浏览器应用必须经服务端中转、Key 不得进浏览器，本项目就是这个中转。

## 启动方法

环境：Node.js ≥ 18（已在 v24 验证）。依赖只有 `ws`，装在项目内。

```bash
cd ~/workspace/moss-live-phone
npm install # 首次

# 方式一：.env 文件
cp.env.example.env # 填入 MOSS_API_KEY
npm start

# 方式二：环境变量
MOSS_API_KEY=你的Key npm start
```

启动日志会打印完整访问 URL，形如：

```
http://127.0.0.1:8787/?t=<随机访问令牌>
```

- 令牌首次启动随机生成，写入 `server/.access-token`（权限 0600），重启不变；也可用环境变量 `ACCESS_TOKEN` 固定。
- 页面校验令牌后会种 cookie，之后同浏览器可直接打开 `/`（方便添加到主屏幕）；`/ws` 中转通道每次都校验令牌。
- 默认只绑 `127.0.0.1:8787`（`HOST`/`PORT` 可改）。**不要改成公网监听**，公网/局域网暴露方案（HTTPS 等）不在本项目范围内，见「已知限制」。

## 使用

1. 打开访问 URL，点「开始对话」，允许麦克风权限。
2. 出现「已连接，可以说话了」后直接说话；它回答时你可以随时插话打断。
3. 「保持屏幕常亮」开关：打开后用 Wake Lock 保持屏幕不熄灭，适合把专用手机（如 Redmi Note 7）长期放在前台待命；切到后台再回来会自动重新申请。浏览器不支持时开关会置灰并给出提示。
4. 点「结束对话」断开并释放麦克风/播放器。

## 协议实现要点（依官方场景指南 + API reference，2026-11-29 核对）

- 连上后第一条消息必须是 `attach_session`（否则上游以 1008 关闭）；收到 `session_attached` 保存 `data.session_id` 后再开麦（`mic_state`）。
- 上行音频：16 kHz 单声道 PCM S16LE 无头，按实时速度持续以二进制帧发送；播放期间与停顿后都不停（模型靠持续音频判断停顿与打断）。客户端用 AudioWorklet 采集（不支持时降级 ScriptProcessor），流式重采样到 16 kHz，每 40 ms 一帧发送。
- 下行音频：48 kHz 单声道 PCM S16LE；每个二进制帧的归属由前一条 `response.audio.context` 的 `run_id/turn_id/chunk_id` 决定，按序排队播放。
- 播放回执（按真实播放进度，不按收到数据的时间）：
- chunk 真正播完 → `playback.chunk.completed`（顶层 `run_id/turn_id/chunk_id`）；
- 收到 `response.audio.done` 且该回复全部播完 → `playback.completed`；
- 收到 `response.audio.stop` → 立即停播该回复、清队列，先补发已播完 chunk 的回执，再发 `playback.stopped`，其中 `played_audio_ms` = 当前未播完 chunk 已播出的毫秒数（没开始播填 0）；
- 收到 `response.interrupted` → 该回复的最终状态，标记结束并清理。
- 状态机实现在 `client/player-core.js`（与浏览器解耦，有单元测试）。
- 字幕：`input.transcript.*` / `output.transcript.*` 的 `data.text` 是当前全文，每次**替换**显示而非追加；`done` 时把定稿追加到对话记录。
- 每 25 秒发一次 `ping` 保活（官方可选事件）。

## 语音中枢 Hub（委派执行通道 + 多模型路由器）

架构一句话：**中转之上加了一层 Hub——前台语音模型把复杂任务委派出来，Hub 落成文件队列交给 Muse 主 agent 执行、结果再回传到对话里播报；执行中要调的第三方大模型统一经多模型路由器按档位选型并记账。**

### 委派执行通道（server/delegation.js）

依据官方 API reference 的「Client delegation」与「Custom tool calls」（2026-11-29 核对）：

- **前置条件**：会话须在 `attach_session` 时带 `delegation: { type: "client" }`，并确认 `session_attached.data.delegation === "client"`，平台才会下发委派任务（网页客户端已带，状态行会显示「委派已启用」）。
- **任务来源（两个下行事件，统一落队列）**：
  - `session.delegation.created`：取 `delegation.id / objective / purpose / context / timeout_ms`（字段在 `data.delegation` 下或平铺在 `data` 顶层都兼容）；
  - `response.function_call_arguments.done`：取 `call_id / name / arguments`，按 `call_id` 去重（`response.done` 可能重复同一 call）。
- **回传路径**（经任务所属连接的 `sendUp`，每条 ≤ 2000 个 Unicode 字符，超长截断并标注 `…[结果过长，已截断]`；回传带固定派生的 `event_id`，重试复用，服务端按 event_id 去重）：
  - 委派任务 → `session.commentary.append`（`delegation_id` + `status: completed|failed` + `content`）；
  - 工具调用 → 先 `conversation.item.create`（`function_call_output`），收到 `conversation.item.created` 后再 `response.create`（`call_ids`）续答。
- **状态流转与清理**：`pending → done / failed / cancelled / expired`。收到 `session.delegation.cancelled` / `response.function_call.cancel_requested` 标 `cancelled`；会话断开（注册表里找不到 session）或超过任务 `timeout_ms`（缺省 5 分钟）标 `expired`；终态任务连同其结果文件一起移入 `tasks/archive/`，迟到的结果一律丢弃不再回传。

### 队列契约（Hub ⇄ Muse 主 agent 的桥）

目录：`tasks/inbox/`（待执行）、`tasks/outbox/`（执行方写结果）、`tasks/archive/`（终态留档）。Muse 侧有监视器取 inbox 执行、写 outbox（监视器不在本仓库内）。

**inbox/`<id>`.json（Hub 写，监视器读）**：

| 字段 | 说明 |
|---|---|
| `id` | 队列任务 id（`t_<时间>_<随机>`），outbox 文件同名对应 |
| `created_at` | ISO 创建时间 |
| `session_id` | 来源 MOSS 会话 id |
| `kind` | `delegation`（委派任务）或 `function_call`（工具调用） |
| `type` | 委派时为 purpose（`task` / `reasoning`）；工具调用时为工具名 |
| `text` | 任务文本：委派的 objective，或工具调用的 arguments 原文 |
| `params` | 结构化参数：委派时为 `{ context: [{role, content}...] }`；工具调用时为 arguments 解析出的对象（解析失败为 null，看 `text`） |
| `delegation_id` / `call_id` | 与平台关联的 id（按 kind 二选一，另一个为 null） |
| `timeout_ms` | 平台给的等待上限（可为 null） |
| `expect` | 期望回报格式：`{ format: "text", max_chars: 2000 }`——结果请给纯文本、控制在 2000 字符内，长内容先摘要 |
| `status` | `pending`（终态由 Hub 回写并归档，监视器不用改） |

**outbox/`<id>`.json（监视器写，Hub 读）**：

| 字段 | 说明 |
|---|---|
| `id` | 与 inbox 的 id 相同（文件名也必须同名） |
| `status` | `ok` 或 `error` |
| `result` | 结果文本（Hub 会按 2000 字符上限截断后回传） |
| `finished_at` | ISO 完成时间（可选） |

流程：监视器轮询 inbox 里的 `pending` 任务 → 执行 → 把结果写成 outbox 同名文件（建议先写临时名再改名，保证 Hub 读到完整 JSON）→ Hub 轮询到结果后回传对话并把两个文件移入 archive。

### 多模型路由器（server/router.js）

统一的 OpenAI 兼容接口（`POST {baseURL}/chat/completions`）封装多家 provider，接口：

```js
const { modelRouter } = createRelayServer(); // 或 createModelRouter({...})
await modelRouter.callModel({ tier: 'cheap', messages, taskId });
// -> { text, provider, model, tier, usage: { inputTokens, outputTokens, totalTokens } }
```

- **配置**：复制 `server/router.config.example.json` 为 `server/router.config.json`，在里面配每家的 `baseURL`、各档位模型名、`apiKeyEnv`（环境变量名）和 `tiers` 里每个档位的 provider 优先序；没有该文件时用内置默认（DeepSeek / 通义千问 / OpenAI）。也可用环境变量 `ROUTER_CONFIG` 指定别的路径。
- **省钱策略**：`tier=cheap` 给摘要、分类、改写等简单活，`tier=strong` 才给复杂推理；每个档位的优先序把便宜的排前面；没有 Key 的 provider 自动跳过，全部没 Key 时抛 `no_provider_available`。换模型/调顺序只改配置，不改代码。
- **记账**：每次调用（成功或失败）往 `logs/usage.jsonl` 追加一行：`{ ts, task_id, tier, provider, model, input_tokens, output_tokens, total_tokens, status, error? }`，日后按 provider/模型汇总算账。委派执行里要调第三方模型时一律走 `callModel` 并带上任务 id，绕过去直连就记不上账。

### 安全说明

- **所有 Key 只在服务端**：MOSS 的 `MOSS_API_KEY` 与各模型 provider 的 Key 都只从服务端环境变量（或本机 `.env`）读；`router.config.json` 里只写环境变量名，永远不写 Key 本身，可以安全进版本库。
- **App 与浏览器端永远不持 Key**：手机网页/App 只拿页面访问令牌连本服务的中转通道，任何 Key 都不下发、不出现在前端代码与配置里。
- 服务默认只绑 `127.0.0.1`；任务队列与 usage 日志都是本机文件，不对外暴露。

## 目录结构

```
server/
index.js HTTP 静态页 + WS 升级与令牌校验 + 令牌注入页面 + Hub 接线
config.js 环境变量/.env 读取（Key、上游地址、端口、队列/日志目录）
access-token.js 访问令牌生成/持久化/校验
relay.js 单连接透明中转（双向文本+二进制，上游未连通前排队）
event-router.js 事件路由：转发之外解析事件并分发给订阅者
session-registry.js 会话注册表：按连接记录 session_id/委派模式
delegation.js 委派执行通道：任务落文件队列、轮询结果、按文档回传、状态清理
router.js 多模型路由器：OpenAI 兼容封装、按 tier 选型、usage 记账
router.config.example.json 路由配置示例（复制为 router.config.json 用）
client/
index.html 极简界面：大号开始/结束按钮、常亮开关、双路字幕、状态行
app.js 会话流程、采集发送、WebAudio 播放适配、Wake Lock
player-core.js 播放队列 + 回执状态机（纯逻辑，浏览器/Node 共用）
pcm.js PCM 转换与流式重采样（纯逻辑）
capture-worklet.js AudioWorklet 采集处理器
styles.css / manifest.webmanifest / icon.svg
test/
mock-upstream.js 按文档事件流造的假上游
relay.test.js 中转集成测试（令牌、鉴权头、双向转发、事件顺序）
hub.test.js Hub 测试（队列落盘→回传全链路、取消/过期清理、路由选型、usage 落盘）
player.test.js 回执状态机单元测试（正常/打断/迟到帧等）
pcm.test.js PCM 与重采样单元测试
tasks/（运行时生成）inbox/ outbox/ archive/ 委派任务文件队列
logs/（运行时生成）usage.jsonl 模型调用用量日志
```

自测：`npm test`（24 个用例，含 mock 上游全流程与 Hub 队列/路由测试；不需要真实 Key）。

## 委派接入点（已实现，细节见上文 Hub 章节）

`server/delegation.js` 的 `attachDelegationExecutor({ router, registry, tasksDir })` 已在 `server/index.js` 的 `createRelayServer` 里接线：中转在透明转发的同时把每条文本事件以 `{ direction, action, data, session, sendUp, sendDown }` 分发给它，它订阅 `session.delegation.created` / `response.function_call_arguments.done` 等事件，把任务落到 `tasks/inbox/`，并把 `tasks/outbox/` 的结果按文档路径回传。`server/router.js` 的多模型路由器同样在 `createRelayServer` 里创建，返回值里以 `modelRouter` 暴露 `callModel({ tier, messages, taskId })` 供委派执行逻辑调用。

## 已知限制

- **v1 只做语音，不做视频**：未实现 `media.mode`/`media.configure` 的 tagged-v1 视频流（摄像头/屏幕帧、VP8 等协商）。
- **HTTPS 限制**：浏览器 `getUserMedia` 只允许在 HTTPS 或 `localhost` 页面用麦克风。本服务默认只监听本机回环地址，**手机直连电脑 IP 打开页面时麦克风会被浏览器拒绝**。把页面安全地暴露给手机（局域网 HTTPS / 内网穿透 / 部署到带证书的服务器等）由主 agent 另行处理，本项目未做任何公网暴露。
- **playback.stopped 字段**：官方 API reference 未给出该事件的完整字段表，本实现按场景指南的描述发顶层 `run_id/turn_id/played_audio_ms`（与其它 playback 事件的顶层字段风格一致）；真实联调时需对照上游实际校验结果确认。
- **未发送 client_context.update**：官方建议连上后上报设备时区（不报默认北京时间），其字段结构在文档中未完整给出，故 v1 未发；用户时区为中国时无影响，联调时可按实际抓包补上。
- **persona/音色未做配置 UI**：当前用默认 persona 与默认音色；`session.update`（`session.persona.prompt` 等）协议已核对，后续可在 attach 后加一次配置。
- **回声**：手机外放时麦克风会收进播放声，已开浏览器回声消除/降噪/自动增益，建议戴耳机使用。
- **单连接单会话**：每个浏览器连接对应一条上游连接与一个会话；断线重连会新建会话（未做 `session_id` 续接）。
- **委派尚未端到端联调**：Hub 的队列与回传逻辑已按文档实现并有 mock 测试，但真实联调还差三件：① 真实 `MOSS_API_KEY` 到位；② 客户端 `attach_session` 已带 `delegation: { type: "client" }`（2026-11-29 主 agent 补改 `client/app.js`，状态行会校验并显示委派是否启用）；③ 回传字段名以文档为准做的防御式实现——`session.commentary.append` 的正文字段名文档未给完整 JSON 示例，本实现用 `content`（与委派 context 条目的字段名一致），首次真连时需对照上游 `session.commentary.appended` / `error` 事件确认，必要时改 `server/delegation.js` 一处即可。
- **Hub 的已知简化**：回传遇到平台 `presentation_capacity`（待播报结果过多）时未做延迟重试，结果会随任务归档保留在 `tasks/archive/` 里可查；委派进度（`session.thinking.append` / commentary `in_progress`）未发送，只回最终结果；Muse 侧的 inbox 监视器不在本仓库内，队列契约见 Hub 章节。
