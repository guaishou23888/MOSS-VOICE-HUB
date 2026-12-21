package com.moss.voice

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * 一次 MOSS-Live 对话会话（原生移植 Web 版 client/app.js 的流程）：
 * 连中转 WS -> attach_session（带 delegation.type=client）-> session_attached 后开麦 ->
 * 16 kHz PCM S16LE 持续推流（播放期间不停）-> 48 kHz PCM 按 context 顺序播放并按真实进度回执 ->
 * response.audio.stop 立即停播清队列并回 playback.stopped。
 */
class ConversationSession(
    context: Context,
    private val wsUrl: String,
    private val listener: Listener,
) {
    interface Listener {
        fun onStatus(text: String)
        fun onSessionReady(sessionId: String?, delegationEnabled: Boolean)
        fun onUserCaption(text: String, isFinal: Boolean)
        fun onModelCaption(text: String, isFinal: Boolean)
        fun onActivity()
        fun onClosed(reason: String)
        fun onError(message: String)
        fun onDeviceLog(text: String)
    }

    private val appContext = context.applicationContext
    private val client = OkHttpClient.Builder()
        .pingInterval(0, TimeUnit.SECONDS) // 协议层用业务 ping（与 Web 版一致，每 25s）
        .build()

    private var ws: WebSocket? = null

    @Volatile
    private var live = false

    @Volatile
    private var sessionId: String? = null
    private var core: PlayerCore? = null
    private var player: AudioPlayer? = null

    private var recorder: AudioRecord? = null
    private var echoCanceler: AcousticEchoCanceler? = null
    private var noiseSuppressor: NoiseSuppressor? = null

    @Volatile
    private var capturing = false
    private var captureThread: Thread? = null
    private var pingExecutor: ScheduledExecutorService? = null

    private fun sendEvent(obj: JSONObject) {
        ws?.send(obj.toString())
    }

    fun start() {
        val request = Request.Builder().url(wsUrl).build()
        core = PlayerCore { obj -> sendEvent(obj) }
        core?.onError = { msg -> Log.w("MossSession", msg) }
        player = AudioPlayer(core!!)
        core?.onChunkReady = { chunk -> player?.enqueue(chunk) }
        player?.start()
        ws = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                listener.onStatus("已连中转，正在创建会话…")
                // 协议要求：第一条消息必须是 attach_session；带 delegation 才会下发后台委派任务
                sendEvent(
                    JSONObject()
                        .put("action", "attach_session")
                        .put("session_id", JSONObject.NULL)
                        .put("delegation", JSONObject().put("type", "client"))
                )
                pingExecutor = Executors.newSingleThreadScheduledExecutor()
                pingExecutor?.scheduleAtFixedRate(
                    { sendEvent(JSONObject().put("action", "ping")) },
                    25, 25, TimeUnit.SECONDS,
                )
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleText(text)
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                core?.handleBinary(bytes.toByteArray())
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                listener.onClosed(reason.ifEmpty { "连接已断开" })
                cleanup()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                listener.onError("连接出错：${t.message ?: t.javaClass.simpleName}")
                cleanup()
            }
        })
    }

    private fun handleText(text: String) {
        val msg = try {
            JSONObject(text)
        } catch (e: Exception) {
            return
        }
        val data = msg.optJSONObject("data") ?: JSONObject()
        when (msg.optString("action")) {
            "session_attached" -> {
                sessionId = data.optString("session_id").ifEmpty { null }
                val delegationEnabled = data.optString("delegation") == "client"
                live = true
                listener.onSessionReady(sessionId, delegationEnabled)
                listener.onActivity()
                sendEvent(JSONObject().put("action", "mic_state").put("enabled", true))
                startCapture()
            }
            "input.speech.started" -> {
                listener.onStatus("正在听你说…")
                listener.onActivity()
            }
            "input.speech.stopped" -> {
                listener.onStatus("它在想…")
                listener.onActivity()
            }
            "input.transcript.updated", "input.transcript.revised" -> {
                val t = data.optString("text")
                if (t.isNotEmpty()) listener.onUserCaption(t, false)
                listener.onActivity()
            }
            "input.transcript.done" -> {
                val t = data.optString("text")
                if (t.isNotEmpty()) listener.onUserCaption(t, true)
                listener.onActivity()
            }
            "output.transcript.updated" -> {
                val t = data.optString("text")
                if (t.isNotEmpty()) listener.onModelCaption(t, false)
                listener.onActivity()
            }
            "output.transcript.done" -> {
                val t = data.optString("text")
                if (t.isNotEmpty()) listener.onModelCaption(t, true)
                listener.onActivity()
            }
            "response.audio.started" -> {
                core?.handleAudioStarted(data.optString("run_id"), data.optString("turn_id"))
                listener.onStatus("它正在回答…")
                listener.onActivity()
            }
            "response.audio.context" -> {
                core?.handleContext(
                    data.optString("run_id"),
                    data.optString("turn_id"),
                    data.optString("chunk_id"),
                )
            }
            "response.audio.done" -> {
                core?.handleAudioDone(data.optString("run_id"), data.optString("turn_id"))
                listener.onActivity()
            }
            "response.audio.stop" -> {
                val runId = data.optString("run_id")
                val turnId = data.optString("turn_id")
                val playedMs = player?.stopReply(runId, turnId) ?: 0
                core?.handleStop(runId, turnId, playedMs)
                listener.onActivity()
            }
            "response.interrupted" -> {
                val runId = data.optString("run_id")
                val turnId = data.optString("turn_id")
                val playedMs = player?.stopReply(runId, turnId) ?: 0
                core?.handleStop(runId, turnId, playedMs)
                core?.handleInterrupted(runId, turnId)
                listener.onStatus("已被打断，继续说吧")
                listener.onActivity()
            }
            "response.ended" -> {
                core?.handleEnded(data.optString("run_id"), data.optString("turn_id"))
                if (live) listener.onStatus("已连接，可以说话了")
                listener.onActivity()
            }
            "relay.error" -> listener.onError(
                "中转错误：${data.optString("message").ifEmpty { data.optString("code") }}"
            )
            "error" -> listener.onError(
                "服务错误：" + listOf(data.optString("code"), data.optString("message"))
                    .filter { it.isNotEmpty() }.joinToString(" ")
            )
            "session.closing" -> listener.onStatus("服务即将断开…")
            // P0 原生直达：Hub 派发的本机指令与本地播报（不经 MOSS 上游）
            "device.command" -> {
                val id = data.optString("id")
                val action = data.optString("action")
                val params = data.optJSONObject("params") ?: JSONObject()
                Thread {
                    val result = DeviceActions.execute(appContext, action, params)
                    listener.onDeviceLog("指令 $action：${result.text}")
                    sendEvent(
                        JSONObject()
                            .put("action", "device.command.result")
                            .put(
                                "data", JSONObject()
                                    .put("id", id)
                                    .put("ok", result.ok)
                                    .put("text", result.text)
                            )
                    )
                }.start()
                listener.onActivity()
            }
            "device.speak" -> {
                val text = data.optString("text")
                if (text.isNotEmpty()) {
                    Speaker.speak(appContext, text)
                    listener.onDeviceLog("播报：$text")
                }
                listener.onActivity()
            }
            else -> Unit
        }
    }

    @SuppressLint("MissingPermission") // Service 启动前已确保 RECORD_AUDIO 已授权
    private fun startCapture() {
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE_UP,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        val rec = AudioRecord(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            SAMPLE_RATE_UP,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            maxOf(minBuf, FRAME_SAMPLES_UP * 2 * 4),
        )
        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            listener.onError("麦克风初始化失败（可能被占用）")
            rec.release()
            return
        }
        recorder = rec
        // 系统回声消除/降噪（可用则启用，效果因机型而异）
        if (AcousticEchoCanceler.isAvailable()) {
            echoCanceler = AcousticEchoCanceler.create(rec.audioSessionId)?.apply { enabled = true }
        }
        if (NoiseSuppressor.isAvailable()) {
            noiseSuppressor = NoiseSuppressor.create(rec.audioSessionId)?.apply { enabled = true }
        }
        capturing = true
        rec.startRecording()
        captureThread = Thread({
            val shorts = ShortArray(FRAME_SAMPLES_UP)
            val buf = ByteBuffer.allocate(FRAME_SAMPLES_UP * 2).order(ByteOrder.LITTLE_ENDIAN)
            while (capturing) {
                val n = rec.read(shorts, 0, shorts.size)
                if (n <= 0) continue
                buf.clear()
                for (i in 0 until n) buf.putShort(shorts[i])
                buf.flip()
                val bytes = ByteArray(buf.remaining())
                buf.get(bytes)
                // 持续发送（含静音与播放期间）：模型靠连续音频判断停顿与打断
                ws?.send(bytes.toByteString())
            }
        }, "moss-capture").apply { start() }
    }

    private fun stopCapture() {
        capturing = false
        captureThread?.join(500)
        captureThread = null
        try {
            recorder?.stop()
        } catch (_: IllegalStateException) {
        }
        echoCanceler?.release()
        echoCanceler = null
        noiseSuppressor?.release()
        noiseSuppressor = null
        recorder?.release()
        recorder = null
    }

    fun end() {
        if (live) {
            try {
                sendEvent(JSONObject().put("action", "mic_state").put("enabled", false))
            } catch (_: Exception) {
            }
        }
        ws?.close(1000, "user end")
        cleanup()
    }

    private fun cleanup() {
        live = false
        pingExecutor?.shutdownNow()
        pingExecutor = null
        stopCapture()
        player?.release()
        player = null
        core = null
        ws = null
        sessionId = null
    }

    companion object {
        private const val SAMPLE_RATE_UP = 16000
        private const val FRAME_SAMPLES_UP = 640 // 40ms @ 16kHz，与 Web 版一致
    }
}
