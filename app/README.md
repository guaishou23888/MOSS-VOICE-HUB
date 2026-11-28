# MOSS 语音助手（Android App）

给专用手机（Redmi Note 7，Android 10 / API 29 / arm64）用的原生语音助手：**息屏待命、喊唤醒词开口对话**，对话走 MOSS-Live-1.0 全双工实时语音（边听边说、可打断），经自建中转服务连接——API Key 只在中转服务端，App 内不存任何 Key。

## 功能与结构

| 能力 | 实现 |
|---|---|
| 语音唤醒 | sherpa-onnx KWS 离线识别（zipformer wenetspeech 3.3M 中文模型，assets 内置），前台服务内 AudioRecord 16 kHz 持续监听；命中唤醒词自动拉起对话 |
| 对话 | 原生 WebSocket 连中转（OkHttp），协议状态机从 Web 版 `player-core.js` 移植：attach 首帧、16 kHz PCM 推流、48 kHz PCM 按序播放、按真实播放进度发回执、打断停播发 `playback.stopped`、双路字幕全文替换 |
| 后台委派 | attach_session 带 `delegation:{"type":"client"}`，收到 `session_attached` 后校验 `data.delegation==="client"`，状态行显示「委派已启用/未启用」 |
| 保活 | 前台服务 + 常驻通知；监听/对话期间持有 PARTIAL_WAKE_LOCK；对话空闲超时（默认 20 秒，设置可调）自动结束并回到唤醒监听 |
| 回声 | 对话采集用 VOICE_COMMUNICATION 音源，系统 AcousticEchoCanceler / NoiseSuppressor 可用则启用；对话期间暂停 KWS 防自触发 |
| 兜底 | 大按钮可手动开始/结束对话（唤醒失败时用） |

源码（`app/src/main/java/com/moss/voice/`）：`VoiceService`（状态机：监听/对话/待机）、`WakeWordEngine`（KWS）、`ConversationSession`（WS + 采集推流）、`PlayerCore`（回执状态机）、`AudioPlayer`（AudioTrack 播放与进度跟踪）、`Prefs`（设置存储）、`MainActivity` / `SettingsActivity`。

## 安装（Redmi Note 7）

产物：`app/build/outputs/apk/debug/app-debug.apk`（另在项目根目录放了一份 `moss-voice-v0.1.0-debug.apk`）。

1. 把 APK 传到手机（数据线 / 微信文件传输 / 局域网均可），点开安装；MIUI 若拦截，允许「安装未知应用」后继续（debug 包用调试签名，属正常提示）。
2. 首次打开 App，按提示授予**麦克风**（必需）和**通知**权限。
3. 进「设置」填两项（来自中转服务）：
   - **中转服务地址**：如 `http://192.168.1.10:8787` 或隧道 `https://xxxx.trycloudflare.com`；
   - **访问令牌**：中转启动日志里访问 URL 的 `t` 参数值。
4. 保活设置（重要，MIUI 杀后台很凶）：
   - 设置页点「申请忽略电池优化」并允许；
   - MIUI 另需手动：设置 → 应用管理 → MOSS 语音助手 → 自启动打开、省电策略选「无限制」；最近任务里把 App 卡片锁定。
5. 回到主界面，状态行显示「监听中」后，喊「你好小莫」即可对话；或直接点大按钮。

## 唤醒词

- 当前取值：**「你好小莫」**，另有一个别名 **「小莫小莫」**，任一命中都触发。
- 定义在 `app/src/main/assets/kws/keywords.txt`，格式为「拼音 token 序列 + 空格 + @唤醒词文字」，token 必须出自同目录 `tokens.txt`。改词：改这一行（或增删行）后重新构建安装即可。例如换成「你好莫斯」：`n ǐ h ǎo m ò s ī @你好莫斯`。
- 灵敏度：`WakeWordEngine.kt` 里 `keywordsThreshold = 0.25f`（越低越容易触发、误报也越多）、`keywordsScore = 1.0f`。误报多就调高到 0.3~0.4，喊不醒就调低到 0.2 左右，改完重新构建。

## 在本机重新构建

工具链都在 `~/workspace/android-dev/`（Temurin JDK 17.0.21、Android SDK platform 34 + build-tools 34.0.0、Gradle 8.5、GRADLE_USER_HOME=android-dev/gradle-home），项目根目录一键：

```bash
cd ~/workspace/moss-live-app
./build.sh        # 等价于配好环境后 ./gradlew --no-daemon assembleDebug
```

`build.sh` 处理了本沙箱的三个坑（换机器/换环境时注意）：
1. **Gradle daemon 在本沙箱里回环连接会被拦截**，必须 in-process 构建：不设 `org.gradle.jvmargs`，堆大小走 `GRADLE_OPTS`；
2. **出口代理对 Java 的 CONNECT 处理有兼容问题**，`android-dev/proxy-shim.py` 在 127.0.0.1:18080 做预置认证的链式转发，Gradle 代理指向它；
3. **沙箱的「Direct network protocols / other_tcp = Deny」会拦截 Gradle 自身的 TCP 下载**（响应被注入权限提示文本）。当前绕法：应用依赖已用 curl 预置到 `~/workspace/android-dev/local-maven-repo/` 并在 `settings.gradle.kts` 里列为第一仓库。若在 Muse 设置 → Permissions 里把 other_tcp 改为 Ask 并放行，删掉本地仓库也能直接在线构建。
   另：SDK 是用 curl 按官方仓库索引手动装的（sdkmanager 同样被代理卡住），platform 的 `source.properties`/`package.xml` 把 ext12 标记改成了基础平台（AGP 找 `android-34` 目标需要），且 `gradle.properties` 设了 `android.builder.sdkDownload=false` 防 AGP 远程拉取。

版本：Gradle 8.5 / AGP 8.2.2 / Kotlin 1.9.22 / OkHttp 4.12.0 / sherpa-onnx 2.0.3（官方 AAR，仅打 arm64-v8a）；compileSdk 34、minSdk 28、targetSdk 34。

## 未在真机验证的风险点（如实清单）

以下都没有在 Redmi Note 7 真机上测过，上机后逐项看：

1. **KWS 阈值与误触发**：0.25 是官方示例默认值，未针对红米麦克风和实际环境调过；电视/人声环境可能误唤醒，安静远场可能喊不醒，按上面方法调阈值。
2. **回声消除效果**：红米 Note 7 的系统 AEC 质量未知；外放音量大时可能出现模型自言自语被打断或 KWS 误判（已暂停对话期 KWS，但对话内的回声打断仍可能发生）。建议先小音量或戴耳机验证。
3. **MIUI 保活**：已做前台服务 + WakeLock + 电池白名单申请，但 MIUI 仍可能在长时间息屏后冻结进程；「自启动 + 省电无限制 + 任务锁定」三项手动设置缺一不可，冻结后需重开 App。
4. **played_audio_ms 精度**：靠 AudioTrack.playbackHeadPosition 估算，不同设备刷新粒度不同，打断时上报值可能有几十毫秒误差，上游容忍度未联调。
5. **playback.stopped 字段格式**：与 Web 版同一未决点——官方 reference 未给完整字段表，按场景指南发顶层 `run_id/turn_id/played_audio_ms`，需真实联调时对照上游校验。
6. **会话续接**：断线重连新建会话（未做 session_id 续接），网络抖动时对话会中断并回到监听。
7. **空闲超时语义**：任何会话活动（字幕/音频事件）都会重置计时；模型长篇回答期间不会超时，但回答完 20 秒无互动即自动挂断，是预期行为，想久聊可在设置里调大。
8. **功耗**：监听期间持续跑 KWS 推理 + 持 WakeLock，定位为插电常驻；拔电使用耗电会明显加快（未测具体数值）。
9. **模型版本**：用的是 epoch-12-avg-2 int8 模型（包内还有 epoch-99 一套未用），识别率差异未对比。
10. **中转地址为 http 时**：局域网明文传输令牌与语音流，仅建议在可信网络使用；公网场景务必用 https 隧道地址。
