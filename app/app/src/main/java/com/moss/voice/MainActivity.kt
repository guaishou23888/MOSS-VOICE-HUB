package com.moss.voice

import android.Manifest
import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.widget.Button
import android.widget.TextView

/** 一屏 UI：状态行、双路字幕、大按钮、设置入口。业务状态都在 VoiceService。 */
class MainActivity : Activity() {

    private lateinit var statusText: TextView
    private lateinit var userCaption: TextView
    private lateinit var modelCaption: TextView
    private lateinit var logText: TextView
    private lateinit var toggleBtn: Button

    private var service: VoiceService? = null
    private var bound = false

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            service = (binder as? VoiceService.LocalBinder)?.service
            bound = true
            service?.uiCallback = { state -> render(state) }
            service?.snapshot()?.let { render(it) }
            service?.onSettingsMayHaveChanged()
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            service = null
            bound = false
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        statusText = findViewById(R.id.statusText)
        userCaption = findViewById(R.id.userCaption)
        modelCaption = findViewById(R.id.modelCaption)
        logText = findViewById(R.id.logText)
        toggleBtn = findViewById(R.id.toggleBtn)

        toggleBtn.setOnClickListener { service?.toggleConversation() }
        findViewById<Button>(R.id.settingsBtn).setOnClickListener {
            startActivity(Intent(this, SettingsActivity::class.java))
        }

        ensurePermissionsThenStart()
    }

    private fun ensurePermissionsThenStart() {
        val needed = mutableListOf<String>()
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.RECORD_AUDIO)
        }
        // P0 原生直达：电话/短信/通讯录（拒绝也不挡语音对话，指令执行时会再提示）
        for (perm in listOf(
            Manifest.permission.CALL_PHONE,
            Manifest.permission.SEND_SMS,
            Manifest.permission.READ_CONTACTS,
        )) {
            if (checkSelfPermission(perm) != PackageManager.PERMISSION_GRANTED) needed.add(perm)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (needed.isEmpty()) {
            startAndBind()
        } else {
            requestPermissions(needed.toTypedArray(), REQ_PERMISSIONS)
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_PERMISSIONS) {
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                startAndBind()
            } else {
                statusText.text = "需要麦克风权限才能用语音功能，请在系统设置里授予后重启 App"
            }
        }
    }

    private fun startAndBind() {
        VoiceService.start(this)
        bindService(Intent(this, VoiceService::class.java), connection, Context.BIND_AUTO_CREATE)
    }

    override fun onResume() {
        super.onResume()
        // 从设置页返回后应用新配置
        service?.onSettingsMayHaveChanged()
        service?.snapshot()?.let { render(it) }
    }

    override fun onDestroy() {
        if (bound) {
            service?.uiCallback = null
            unbindService(connection)
            bound = false
        }
        super.onDestroy()
    }

    private fun render(state: VoiceService.UiState) {
        statusText.text = state.status
        userCaption.text = state.userCaption
        modelCaption.text = state.modelCaption
        logText.text = state.log
        toggleBtn.text = if (state.mode == VoiceService.Mode.CONVERSATION) "结束对话" else "开始对话"
    }

    companion object {
        private const val REQ_PERMISSIONS = 42
    }
}
