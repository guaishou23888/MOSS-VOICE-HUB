package com.moss.voice

import android.content.Context
import android.content.SharedPreferences

/** App 配置（SharedPreferences）。绝不存 MOSS API Key —— Key 只在中转服务端。 */
class Prefs(context: Context) {
    private val sp: SharedPreferences =
        context.getSharedPreferences("moss_voice", Context.MODE_PRIVATE)

    /** 中转服务基础地址，如 http://192.168.1.10:8787（不带末尾斜杠也可） */
    var relayBase: String
        get() = sp.getString(KEY_RELAY_BASE, "") ?: ""
        set(v) = sp.edit().putString(KEY_RELAY_BASE, v.trim().trimEnd('/')).apply()

    /** 中转访问令牌（URL 里的 t 参数） */
    var token: String
        get() = sp.getString(KEY_TOKEN, "") ?: ""
        set(v) = sp.edit().putString(KEY_TOKEN, v.trim()).apply()

    /** 是否启用语音唤醒监听 */
    var wakeEnabled: Boolean
        get() = sp.getBoolean(KEY_WAKE, true)
        set(v) = sp.edit().putBoolean(KEY_WAKE, v).apply()

    /** 对话空闲超时（秒）：无任何活动超过此时长自动结束对话、回到唤醒监听 */
    var idleTimeoutSec: Int
        get() = sp.getInt(KEY_IDLE, 20)
        set(v) = sp.edit().putInt(KEY_IDLE, v.coerceIn(5, 300)).apply()

    /** 由基础地址推导 WebSocket 地址：http→ws、https→wss，路径 /ws?t=<令牌> */
    fun webSocketUrl(): String? {
        val base = relayBase
        if (base.isEmpty() || token.isEmpty()) return null
        val wsBase = when {
            base.startsWith("https://") -> "wss://" + base.removePrefix("https://")
            base.startsWith("http://") -> "ws://" + base.removePrefix("http://")
            else -> return null
        }
        return "$wsBase/ws?t=${java.net.URLEncoder.encode(token, "UTF-8")}"
    }

    companion object {
        private const val KEY_RELAY_BASE = "relay_base"
        private const val KEY_TOKEN = "token"
        private const val KEY_WAKE = "wake_enabled"
        private const val KEY_IDLE = "idle_timeout_sec"
    }
}
