package com.aigate.phonerelay

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** 開機（或 App 更新）後自動啟動中繼服務 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (Prefs.token(context).isNotBlank()) RelayService.start(context)
    }
}
