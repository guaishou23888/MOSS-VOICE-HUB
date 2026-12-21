package com.moss.voice

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log

/**
 * 前台服务：托管唤醒词监听（KWS）与对话会话，通知栏常驻。
 *
 * 状态机：
 *  - LISTENING：KWS 监听中（唤醒开关开、无对话）——喊「你好小莫」或点按钮开始对话；
 *  - CONVERSATION：对话进行中，KWS 暂停（防扬声器回声误触发）；
 *  - IDLE：唤醒开关关、无对话，只能点按钮开始。
 * 对话空闲超时（设置可调，默认 20 秒）自动结束对话并回到 LISTENING。
 * PARTIAL_WAKE_LOCK 在监听与对话期间持有（专用机插电常驻，息屏待命需要；见 README 电池说明）。
 */
class VoiceService : Service() {

    enum class Mode { IDLE, LISTENING, CONVERSATION }

    data class UiState(
        val mode: Mode,
        val status: String,
        val userCaption: String,
        val modelCaption: String,
        val log: String,
    )

    inner class LocalBinder : Binder() {
        val service: VoiceService get() = this@VoiceService
    }

    private val binder = LocalBinder()
    private lateinit var prefs: Prefs
    private var wakeEngine: WakeWordEngine? = null
    private var session: ConversationSession? = null
    private var sessionUrl: String? = null
    private var wakeLock: PowerManager.WakeLock? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private var idleTimer: Runnable? = null

    @Volatile
    var mode: Mode = Mode.IDLE
        private set

    private var statusText = "服务已启动"
    private var userCaption = ""
    private var modelCaption = ""
    private val logLines = mutableListOf<String>()

    /** Activity 注册的 UI 回调（主线程调用） */
    var uiCallback: ((UiState) -> Unit)? = null

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        createNotificationChannel()
        startForegroundCompat(buildNotification("正在启动…"))
        wakeEngine = WakeWordEngine(
            context = this,
            onWakeWord = { keyword -> mainHandler.post { onWakeWordHit(keyword) } },
            onError = { msg -> mainHandler.post { setStatus(msg) } },
        )
        applyWakeSetting()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return START_STICKY
    }

    override fun onDestroy() {
        cancelIdleTimer()
        session?.end()
        session = null
        wakeEngine?.release()
        wakeEngine = null
        releaseWakeLock()
        super.onDestroy()
    }

    // ---------- 对外操作（Activity 调用） ----------

    fun snapshot(): UiState = UiState(mode, statusText, userCaption, modelCaption, logLines.joinToString("\n"))

    /** 点大按钮：对话中->结束；否则->手动开始（唤醒失败时的兜底） */
    fun toggleConversation() {
        if (mode == Mode.CONVERSATION) endConversation(manual = true) else startConversation()
    }

    /** 设置可能变化后调用：应用唤醒开关；中转地址变了且正在对话则断开重连 */
    fun onSettingsMayHaveChanged() {
        if (mode == Mode.CONVERSATION) {
            val newUrl = prefs.webSocketUrl()
            if (newUrl != sessionUrl) {
                endConversation(manual = false)
                setStatus("配置已更新，下次对话生效")
                return
            }
            scheduleIdleTimer() // 空闲超时可能被改
        }
        applyWakeSetting()
    }

    // ---------- 状态机 ----------

    private fun applyWakeSetting() {
        if (mode == Mode.CONVERSATION) return
        if (prefs.wakeEnabled) {
            startListening()
        } else {
            wakeEngine?.stop()
            mode = Mode.IDLE
            releaseWakeLock()
            setStatus("待机中（唤醒已关，点按钮开始对话）")
        }
    }

    private fun startListening() {
        if (mode == Mode.CONVERSATION) return
        mode = Mode.LISTENING
        acquireWakeLock()
        wakeEngine?.start()
        setStatus("监听中：喊「你好小莫」或点按钮开始对话")
    }

    private fun onWakeWordHit(keyword: String) {
        if (mode != Mode.LISTENING) return
        Log.i(TAG, "唤醒词命中：$keyword")
        startConversation()
    }

    private fun startConversation() {
        if (mode == Mode.CONVERSATION) return
        val url = prefs.webSocketUrl()
        if (url == null) {
            setStatus("请先在「设置」里填写中转地址和令牌")
            if (mode != Mode.LISTENING && prefs.wakeEnabled) startListening()
            return
        }
        // 对话期间暂停 KWS（防扬声器回声误触发），先停监听释放麦克风
        wakeEngine?.stop()
        mode = Mode.CONVERSATION
        acquireWakeLock()
        userCaption = ""
        modelCaption = ""
        setStatus("正在连接…")
        sessionUrl = url
        val s = ConversationSession(this, url, sessionListener)
        session = s
        scheduleIdleTimer()
        s.start()
    }

    private fun endConversation(manual: Boolean) {
        if (mode != Mode.CONVERSATION) return
        cancelIdleTimer()
        session?.end()
        session = null
        sessionUrl = null
        mode = Mode.IDLE
        if (manual) setStatus("已结束对话")
        // 回到唤醒监听
        if (prefs.wakeEnabled) startListening() else releaseWakeLock()
    }

    private val sessionListener = object : ConversationSession.Listener {
        override fun onStatus(text: String) {
            mainHandler.post { setStatus(text) }
        }

        override fun onSessionReady(sessionId: String?, delegationEnabled: Boolean) {
            mainHandler.post {
                val d = if (delegationEnabled) "委派已启用" else "委派未启用"
                setStatus("已连接，可以说话了（会话 ${sessionId ?: "?"} · $d）")
            }
        }

        override fun onUserCaption(text: String, isFinal: Boolean) {
            mainHandler.post {
                userCaption = text
                if (isFinal) addLog("你：$text")
                pushUi()
            }
        }

        override fun onModelCaption(text: String, isFinal: Boolean) {
            mainHandler.post {
                modelCaption = text
                if (isFinal) addLog("它：$text")
                pushUi()
            }
        }

        override fun onActivity() {
            mainHandler.post { if (mode == Mode.CONVERSATION) scheduleIdleTimer() }
        }

        override fun onClosed(reason: String) {
            mainHandler.post {
                if (mode == Mode.CONVERSATION) {
                    setStatus(reason)
                    endConversation(manual = false)
                }
            }
        }

        override fun onDeviceLog(text: String) {
            mainHandler.post {
                addLog(text)
                pushUi()
            }
        }

        override fun onError(message: String) {
            mainHandler.post {
                setStatus(message)
                if (mode == Mode.CONVERSATION) endConversation(manual = false)
            }
        }
    }

    // ---------- 空闲超时 ----------

    private fun scheduleIdleTimer() {
        cancelIdleTimer()
        val timeoutMs = prefs.idleTimeoutSec * 1000L
        idleTimer = Runnable {
            if (mode == Mode.CONVERSATION) {
                setStatus("对话空闲超时，已回到唤醒监听")
                endConversation(manual = false)
            }
        }
        mainHandler.postDelayed(idleTimer!!, timeoutMs)
    }

    private fun cancelIdleTimer() {
        idleTimer?.let { mainHandler.removeCallbacks(it) }
        idleTimer = null
    }

    // ---------- UI / 通知 / WakeLock ----------

    private fun setStatus(text: String) {
        statusText = text
        updateNotification(text)
        pushUi()
    }

    private fun addLog(line: String) {
        logLines.add(line)
        while (logLines.size > 100) logLines.removeAt(0)
    }

    private fun pushUi() {
        uiCallback?.invoke(snapshot())
    }

    private fun createNotificationChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL_ID, "语音助手服务", NotificationManager.IMPORTANCE_LOW,
        )
        nm.createNotificationChannel(channel)
    }

    private fun buildNotification(text: String): Notification {
        val intent = Intent(this, MainActivity::class.java)
        val pending = PendingIntent.getActivity(
            this, 0, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("MOSS 语音助手")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentIntent(pending)
            .setOngoing(true)
            .build()
    }

    private fun updateNotification(text: String) {
        val nm = getSystemService(NotificationManager::class.java)
        nm.notify(NOTIF_ID, buildNotification(text))
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        } else {
            startForeground(NOTIF_ID, notification)
        }
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MossVoice:conversation").apply {
            setReferenceCounted(false)
            acquire()
        }
    }

    private fun releaseWakeLock() {
        if (wakeLock?.isHeld == true) wakeLock?.release()
        wakeLock = null
    }

    companion object {
        private const val TAG = "VoiceService"
        private const val CHANNEL_ID = "moss_voice_service"
        private const val NOTIF_ID = 1001

        fun start(context: Context) {
            val intent = Intent(context, VoiceService::class.java)
            context.startForegroundService(intent)
        }
    }
}
