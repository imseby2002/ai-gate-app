package com.aigate.phonerelay

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast

/** 設定畫面：配對、啟動服務、開啟無障礙／電池設定、測試發送 */
class MainActivity : Activity() {
    private lateinit var statusView: TextView
    private lateinit var serverInput: EditText
    private lateinit var codeInput: EditText
    private lateinit var nameInput: EditText
    private lateinit var testChatInput: EditText

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)

        val pad = (16 * resources.displayMetrics.density).toInt()
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad, pad, pad) }
        fun label(t: String) = TextView(this).apply { text = t; textSize = 14f; setPadding(0, pad / 2, 0, 4) }
        fun input(hint: String, value: String = "") = EditText(this).apply { this.hint = hint; setText(value); inputType = InputType.TYPE_CLASS_TEXT }
        fun button(t: String, onClick: () -> Unit) = Button(this).apply { text = t; setOnClickListener { onClick() } }

        statusView = TextView(this).apply { textSize = 15f; setPadding(0, 0, 0, pad) }
        root.addView(statusView)

        root.addView(label("1. 配對（在客服工作台「自建表單 → 手機中繼」新增手機取得配對碼）"))
        serverInput = input("伺服器網址", Prefs.server(this)).apply { inputType = InputType.TYPE_TEXT_VARIATION_URI }
        nameInput = input("手機名稱（例如 ROG 手機）", Prefs.deviceName(this))
        codeInput = input("配對碼 XXXX-XXXX").apply { inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS }
        root.addView(serverInput); root.addView(nameInput); root.addView(codeInput)
        root.addView(button("配對") { pair() })

        root.addView(label("2. 開啟無障礙服務（讓 App 能在 LINE 裡選聊天室並按傳送）"))
        root.addView(button("開啟無障礙設定") { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) })

        root.addView(label("3. 不要讓系統關掉這支 App"))
        root.addView(button("設定電池不最佳化") { requestIgnoreBattery() })

        root.addView(label("4. 啟動／停止中繼服務"))
        root.addView(button("啟動服務") { RelayService.start(this); refresh() })
        root.addView(button("停止服務") { RelayService.stop(this); refresh() })

        root.addView(label("5. 測試：在這支手機用 LINE 發一則測試訊息到指定聊天室"))
        testChatInput = input("聊天室或群組名稱（和 LINE 上顯示的一樣）")
        root.addView(testChatInput)
        root.addView(button("測試發送") { testSend() })

        root.addView(label("注意：這支手機的螢幕鎖定請設為「無」，並保持 LINE 已登入。"))

        setContentView(ScrollView(this).apply { addView(root, ViewGroup.LayoutParams(-1, -2)) })
        refresh()
    }

    override fun onResume() { super.onResume(); refresh() }

    private fun refresh() {
        val paired = Prefs.token(this).isNotBlank()
        val a11y = RelayAccessibilityService.instance != null
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val battery = pm.isIgnoringBatteryOptimizations(packageName)
        statusView.text = buildString {
            append(if (paired) "✅ 已配對" else "⚠️ 尚未配對").append('\n')
            append(if (a11y) "✅ 無障礙服務已開啟" else "⚠️ 無障礙服務未開啟").append('\n')
            append(if (battery) "✅ 電池不最佳化" else "⚠️ 電池最佳化中（可能被系統關掉）").append('\n')
            val last = Prefs.lastStatus(this@MainActivity)
            if (last.isNotBlank()) append("狀態：").append(last)
        }
    }

    private fun pair() {
        val server = serverInput.text.toString().trim().ifBlank { Prefs.DEFAULT_SERVER }
        val code = codeInput.text.toString().trim()
        val name = nameInput.text.toString().trim().ifBlank { Build.MODEL }
        if (code.isBlank()) { toast("請輸入配對碼"); return }
        Thread {
            try {
                val token = Api.pair(server, code, name)
                Prefs.setServer(this, server); Prefs.setToken(this, token); Prefs.setDeviceName(this, name)
                runOnUiThread { toast("配對成功"); codeInput.setText(""); RelayService.start(this); refresh() }
            } catch (e: Exception) {
                runOnUiThread { toast("配對失敗：${e.message}") }
            }
        }.start()
    }

    @SuppressLint("BatteryLife")
    private fun requestIgnoreBattery() {
        try {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        } catch (e: Exception) {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }

    private fun testSend() {
        val chat = testChatInput.text.toString().trim()
        if (chat.isBlank()) { toast("請輸入聊天室名稱"); return }
        Thread {
            val err = LineSender.send(this, chat, "【AI-GATE 手機中繼測試】這是一則測試訊息")
            runOnUiThread { toast(err ?: "已送出，請到 LINE 確認"); refresh() }
        }.start()
    }

    private fun toast(t: String) = Toast.makeText(this, t, Toast.LENGTH_LONG).show()
}
