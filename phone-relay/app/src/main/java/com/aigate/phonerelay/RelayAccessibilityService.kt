package com.aigate.phonerelay

import android.accessibilityservice.AccessibilityService
import android.view.accessibility.AccessibilityEvent

/** 無障礙服務：只用來讀取 LINE 畫面上的元件並點擊（實際操作邏輯在 LineSender） */
class RelayAccessibilityService : AccessibilityService() {
    companion object {
        @Volatile var instance: RelayAccessibilityService? = null
            private set
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        instance = null
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) { /* 不需要即時處理事件，LineSender 會主動讀畫面 */ }
    override fun onInterrupt() {}
}
