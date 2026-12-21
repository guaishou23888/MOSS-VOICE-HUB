package com.moss.voice

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.SystemClock
import android.provider.AlarmClock
import android.provider.ContactsContract
import android.speech.tts.TextToSpeech
import android.telephony.SmsManager
import org.json.JSONObject
import java.util.Locale

/**
 * P0 原生直达执行层：Hub 解析语音指令后经 device.command 派发到这里，
 * 用 Android 原生 Intent/API 确定性执行，不看屏幕、不走视觉模型。
 *
 * 安全边界：打电话/发短信在 Hub 侧已走语音复述确认才派发到这里；
 * 本层再做权限与联系人唯一性校验——同名联系人多个时拒绝执行并回报，
 * 绝不猜。付款类动作不在指令集内。
 */
object DeviceActions {

    data class Result(val ok: Boolean, val text: String)

    fun execute(context: Context, action: String, params: JSONObject): Result {
        return try {
            when (action) {
                "call_contact" -> callContact(context, params.optString("name"))
                "call_number" -> callNumber(context, params.optString("number"))
                "send_sms" -> sendSms(context, params.optString("name"), params.optString("text"))
                "set_alarm" -> setAlarm(
                    context,
                    params.optInt("hour"), params.optInt("minute"),
                    params.optString("label", "起床"),
                )
                "set_reminder" -> setReminder(
                    context,
                    params.optInt("delayMinutes"), params.optString("label"),
                )
                "open_app" -> openApp(context, params.optString("name"))
                "flashlight" -> flashlight(context, params.optBoolean("on"))
                "volume" -> volume(context, params)
                "battery" -> battery(context)
                else -> Result(false, "不支持的指令：$action")
            }
        } catch (e: SecurityException) {
            Result(false, "权限不足，请在 App 里授予电话、短信和通讯录权限后重试")
        } catch (e: Exception) {
            Result(false, "执行失败：${e.message ?: e.javaClass.simpleName}")
        }
    }

    private fun hasPermission(context: Context, permission: String): Boolean =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    /** 按显示名查联系人号码：精确匹配优先；多个候选返回 null 并在 second 里说明。 */
    private fun lookupNumber(context: Context, name: String): Pair<String?, String?> {
        if (!hasPermission(context, Manifest.permission.READ_CONTACTS)) {
            return null to "还没授权通讯录权限，请打开 App 点授权"
        }
        val uri = ContactsContract.CommonDataKinds.Phone.CONTENT_URI
        val projection = arrayOf(
            ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
            ContactsContract.CommonDataKinds.Phone.NUMBER,
        )
        val matches = mutableListOf<Pair<String, String>>()
        context.contentResolver.query(uri, projection, null, null, null)?.use { cursor ->
            val nameIdx = cursor.getColumnIndex(projection[0])
            val numIdx = cursor.getColumnIndex(projection[1])
            while (cursor.moveToNext()) {
                val display = cursor.getString(nameIdx) ?: continue
                val number = cursor.getString(numIdx) ?: continue
                if (display == name || display.contains(name) || name.contains(display)) {
                    matches.add(display to number.replace(Regex("[\\s-]"), ""))
                }
            }
        }
        if (matches.isEmpty()) return null to "通讯录里没找到$name"
        val exact = matches.filter { it.first == name }.distinctBy { it.second }
        val pool = if (exact.isNotEmpty()) exact else matches.distinctBy { it.second }
        if (pool.size > 1) {
            val names = pool.map { it.first }.distinct().joinToString("、")
            return null to "找到多个匹配：$names，请说全名"
        }
        return pool[0].second to null
    }

    private fun callContact(context: Context, name: String): Result {
        if (name.isBlank()) return Result(false, "没听清要给谁打电话")
        val (number, error) = lookupNumber(context, name)
        if (number == null) return Result(false, error ?: "没找到$name")
        return callNumber(context, number, name)
    }

    private fun callNumber(context: Context, number: String, displayName: String = number): Result {
        if (number.isBlank()) return Result(false, "号码为空")
        if (!hasPermission(context, Manifest.permission.CALL_PHONE)) {
            // 无直接拨号权限时降级到拨号盘预填，仍需手动点拨出
            val intent = Intent(Intent.ACTION_DIAL, Uri.parse("tel:$number"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            return Result(true, "已打开拨号盘，号码是$displayName，点一下拨出")
        }
        val intent = Intent(Intent.ACTION_CALL, Uri.parse("tel:$number"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
        return Result(true, "正在给${displayName}打电话")
    }

    private fun sendSms(context: Context, name: String, text: String): Result {
        if (name.isBlank() || text.isBlank()) return Result(false, "短信收件人或内容为空")
        if (!hasPermission(context, Manifest.permission.SEND_SMS)) {
            return Result(false, "还没授权短信权限，请打开 App 点授权")
        }
        val (number, error) = lookupNumber(context, name)
        if (number == null) return Result(false, error ?: "没找到$name")
        val smsManager = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            context.getSystemService(SmsManager::class.java)
        } else {
            @Suppress("DEPRECATION") SmsManager.getDefault()
        }
        val parts = smsManager.divideMessage(text)
        if (parts.size > 1) {
            smsManager.sendMultipartTextMessage(number, null, parts, null, null)
        } else {
            smsManager.sendTextMessage(number, null, text, null, null)
        }
        return Result(true, "短信已发给$name")
    }

    private fun setAlarm(context: Context, hour: Int, minute: Int, label: String): Result {
        val intent = Intent(AlarmClock.ACTION_SET_ALARM).apply {
            putExtra(AlarmClock.EXTRA_HOUR, hour)
            putExtra(AlarmClock.EXTRA_MINUTES, minute)
            putExtra(AlarmClock.EXTRA_MESSAGE, label)
            putExtra(AlarmClock.EXTRA_SKIP_UI, true)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (intent.resolveActivity(context.packageManager) == null) {
            return Result(false, "这台手机上没有可用的闹钟应用")
        }
        context.startActivity(intent)
        return Result(true, "闹钟已设好，${hour}点${if (minute == 0) "整" else "${minute}分"}")
    }

    private fun setReminder(context: Context, delayMinutes: Int, label: String): Result {
        if (delayMinutes <= 0) return Result(false, "提醒时间不对")
        val triggerAt = SystemClock.elapsedRealtime() + delayMinutes * 60_000L
        val intent = Intent(context, ReminderReceiver::class.java).apply {
            putExtra(ReminderReceiver.EXTRA_LABEL, label)
        }
        val pending = PendingIntent.getBroadcast(
            context, (System.currentTimeMillis() % Int.MAX_VALUE).toInt(), intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val alarmManager = context.getSystemService(AlarmManager::class.java)
        // Android 10 无需 SCHEDULE_EXACT_ALARM 权限；12+ 若未授权精确闹钟会抛 SecurityException，
        // 降级为普通 setAndAllowWhileIdle。
        try {
            alarmManager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pending)
        } catch (e: SecurityException) {
            alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pending)
        }
        return Result(true, "好，${delayMinutes}分钟后提醒你$label")
    }

    /** 常用 App 别名 -> 包名；查不到再按桌面标签名搜索。 */
    private val appAliases = mapOf(
        "微信" to "com.tencent.mm",
        "企业微信" to "com.tencent.wework",
        "淘宝" to "com.taobao.taobao",
        "京东" to "com.jingdong.app.mall",
        "拼多多" to "com.xunmeng.pinduoduo",
        "支付宝" to "com.eg.android.AlipayGphone",
        "抖音" to "com.ss.android.ugc.aweme",
        "小红书" to "com.xingin.xhs",
        "美团" to "com.sankuai.meituan",
        "高德地图" to "com.autonavi.minimap",
        "百度地图" to "com.baidu.BaiduMap",
        "哔哩哔哩" to "tv.danmaku.bili",
        "b站" to "tv.danmaku.bili",
        "QQ" to "com.tencent.mobileqq",
        "设置" to "com.android.settings",
        "相机" to "com.android.camera",
        "相册" to "com.miui.gallery",
        "浏览器" to "com.android.browser",
        "时钟" to "com.android.deskclock",
        "日历" to "com.android.calendar",
    )

    private fun openApp(context: Context, name: String): Result {
        if (name.isBlank()) return Result(false, "没听清要打开什么")
        val pm = context.packageManager
        appAliases[name]?.let { pkg ->
            pm.getLaunchIntentForPackage(pkg)?.let { intent ->
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(intent)
                return Result(true, "已打开$name")
            }
        }
        // 按桌面标签搜索（精确优先，其次包含）
        val launcherIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val apps = pm.queryIntentActivities(launcherIntent, 0)
        val exact = apps.firstOrNull { it.loadLabel(pm).toString() == name }
        val fuzzy = apps.firstOrNull { it.loadLabel(pm).toString().contains(name) }
        val target = exact ?: fuzzy ?: return Result(false, "没找到叫${name}的应用")
        val intent = Intent(Intent.ACTION_MAIN).apply {
            addCategory(Intent.CATEGORY_LAUNCHER)
            setClassName(target.activityInfo.packageName, target.activityInfo.name)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
        return Result(true, "已打开${target.loadLabel(pm)}")
    }

    private fun flashlight(context: Context, on: Boolean): Result {
        val cameraManager = context.getSystemService(CameraManager::class.java)
        val cameraId = cameraManager.cameraIdList.firstOrNull { id ->
            cameraManager.getCameraCharacteristics(id)
                .get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
        } ?: return Result(false, "这台手机没有闪光灯")
        cameraManager.setTorchMode(cameraId, on)
        return Result(true, if (on) "手电筒已打开" else "手电筒已关闭")
    }

    private fun volume(context: Context, params: JSONObject): Result {
        val audio = context.getSystemService(AudioManager::class.java)
        val stream = AudioManager.STREAM_MUSIC
        when {
            params.has("mute") -> {
                audio.adjustStreamVolume(
                    stream,
                    if (params.optBoolean("mute")) AudioManager.ADJUST_MUTE else AudioManager.ADJUST_UNMUTE,
                    AudioManager.FLAG_SHOW_UI,
                )
                return Result(true, if (params.optBoolean("mute")) "已静音" else "已取消静音")
            }
            params.has("levelPercent") -> {
                val max = audio.getStreamMaxVolume(stream)
                val target = (max * params.optInt("levelPercent") / 100.0).toInt().coerceIn(0, max)
                audio.setStreamVolume(stream, target, AudioManager.FLAG_SHOW_UI)
                return Result(true, "音量已调到${params.optInt("levelPercent")}%")
            }
            else -> {
                val delta = params.optInt("delta", 0)
                audio.adjustStreamVolume(
                    stream,
                    if (delta >= 0) AudioManager.ADJUST_RAISE else AudioManager.ADJUST_LOWER,
                    AudioManager.FLAG_SHOW_UI,
                )
                return Result(true, if (delta >= 0) "音量已调大" else "音量已调小")
            }
        }
    }

    private fun battery(context: Context): Result {
        val batteryManager = context.getSystemService(BatteryManager::class.java)
        val level = batteryManager.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val charging = batteryManager.isCharging
        return Result(true, "电量还剩${level}%${if (charging) "，正在充电" else ""}")
    }
}

/** 提醒到点：发高优先级通知（专用机常驻，通知即提醒）。 */
class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val label = intent.getStringExtra(EXTRA_LABEL) ?: "提醒"
        val nm = context.getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "语音提醒", NotificationManager.IMPORTANCE_HIGH),
            )
        }
        val openIntent = PendingIntent.getActivity(
            context, 0, Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(context, CHANNEL_ID)
            .setContentTitle("提醒")
            .setContentText(label)
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setContentIntent(openIntent)
            .setAutoCancel(true)
            .build()
        nm.notify((System.currentTimeMillis() % Int.MAX_VALUE).toInt(), notification)
        Speaker.speak(context, "提醒你，$label")
    }

    companion object {
        const val EXTRA_LABEL = "label"
        private const val CHANNEL_ID = "moss_reminder"
    }
}

/** 本地 TTS：播报确认询问与执行结果，不依赖 MOSS 模型是否愿意复述。 */
object Speaker {
    private var tts: TextToSpeech? = null
    private var ready = false
    private val pending = mutableListOf<String>()

    @Synchronized
    fun speak(context: Context, text: String) {
        if (text.isBlank()) return
        if (tts == null) {
            tts = TextToSpeech(context.applicationContext) { status ->
                synchronized(this) {
                    ready = status == TextToSpeech.SUCCESS
                    if (ready) {
                        tts?.language = Locale.CHINA
                        pending.forEach { speakNow(it) }
                    }
                    pending.clear()
                }
            }
        }
        if (ready) speakNow(text) else pending.add(text)
    }

    private fun speakNow(text: String) {
        tts?.speak(text, TextToSpeech.QUEUE_ADD, null, "moss-${System.nanoTime()}")
    }
}
