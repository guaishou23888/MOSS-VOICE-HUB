package com.moss.voice

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.widget.Button
import android.widget.EditText
import android.widget.Switch
import android.widget.Toast

/** 设置页：中转地址/令牌/唤醒开关/空闲超时，存 SharedPreferences（见 Prefs）。 */
class SettingsActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_settings)
        val prefs = Prefs(this)

        val relayInput = findViewById<EditText>(R.id.relayBaseInput)
        val tokenInput = findViewById<EditText>(R.id.tokenInput)
        val wakeSwitch = findViewById<Switch>(R.id.wakeSwitch)
        val idleInput = findViewById<EditText>(R.id.idleTimeoutInput)

        relayInput.setText(prefs.relayBase)
        tokenInput.setText(prefs.token)
        wakeSwitch.isChecked = prefs.wakeEnabled
        idleInput.setText(prefs.idleTimeoutSec.toString())

        findViewById<Button>(R.id.saveBtn).setOnClickListener {
            prefs.relayBase = relayInput.text.toString()
            prefs.token = tokenInput.text.toString()
            prefs.wakeEnabled = wakeSwitch.isChecked
            prefs.idleTimeoutSec = idleInput.text.toString().toIntOrNull() ?: 20
            Toast.makeText(this, "已保存", Toast.LENGTH_SHORT).show()
            finish()
        }

        findViewById<Button>(R.id.batteryBtn).setOnClickListener {
            try {
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:$packageName")
                }
                startActivity(intent)
            } catch (e: Exception) {
                Toast.makeText(this, "打开失败，请到系统设置→电池里手动设置", Toast.LENGTH_LONG).show()
            }
        }
    }
}
