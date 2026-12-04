package com.aigate.phonerelay

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.graphics.Path
import android.graphics.Rect
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo

/**
 * 用手機上的個人 LINE 把文字發到指定聊天室／群組：
 * 1. 以 LINE 的「分享」開啟選擇傳送對象畫面（帶入要發的文字）
 * 2. 在搜尋框輸入聊天室名稱 → 點選完全相同名稱的聊天室
 * 3. 按「傳送」
 * 全程只靠畫面上看得到的文字找元件（LINE 改版或語系不同時，可能要調整下面的關鍵字）。
 * 回傳 null 表示成功；否則回傳失敗原因（會回報到網頁的發送紀錄）。
 */
object LineSender {
    const val LINE_PKG = "jp.naver.line.android"
    private val SEARCH_LABELS = listOf("搜尋", "搜索", "Search", "검색", "検索")
    private val SEND_LABELS = listOf("傳送", "送出", "发送", "發送", "Send", "分享", "Share", "確定", "确定", "OK", "送信", "전송")

    fun send(ctx: Context, chatName: String, text: String): String? {
        val svc = RelayAccessibilityService.instance
            ?: return "無障礙服務未開啟：請到 設定 → 無障礙 → AI-GATE 手機中繼 開啟"
        val km = ctx.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
        if (km.isKeyguardLocked && km.isDeviceSecure) return "手機螢幕上鎖中（有密碼／圖形鎖），無法操作 LINE，請把這支手機的螢幕鎖定設為「無」"
        if (ctx.packageManager.getLaunchIntentForPackage(LINE_PKG) == null) return "這支手機沒有安裝 LINE"

        val share = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, text)
            setPackage(LINE_PKG)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        }
        try {
            // 由無障礙服務啟動（系統綁定的服務可以從背景開啟畫面）
            svc.startActivity(share)
        } catch (e: Exception) {
            return "無法開啟 LINE 分享畫面：${e.message}"
        }

        try {
            if (!waitFor(10_000) { svc.rootInActiveWindow?.packageName == LINE_PKG }) return "等不到 LINE 畫面（10 秒）"
            Thread.sleep(1200)

            // 2. 搜尋聊天室
            var input = waitNode(svc, 3000) { it.isEditable || it.className?.toString()?.contains("EditText") == true }
            if (input == null) {
                val searchBtn = findFirst(svc) { n -> SEARCH_LABELS.any { label -> n.label().contains(label) } }
                if (searchBtn != null) click(svc, searchBtn)
                input = waitNode(svc, 3000) { it.isEditable || it.className?.toString()?.contains("EditText") == true }
            }
            if (input != null) {
                val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, chatName) }
                input.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
                input.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
                Thread.sleep(1800)
            }

            val target = waitNode(svc, 5000) { n -> !n.isEditable && n.label() == chatName.trim() }
                ?: waitNode(svc, 1500) { n -> !n.isEditable && n.label().contains(chatName.trim()) }
                ?: return "找不到聊天室「$chatName」：請確認名稱和手機 LINE 上顯示的完全一樣"
            if (!click(svc, target)) return "無法點選聊天室「$chatName」"
            Thread.sleep(1200)

            // 3. 按傳送（取畫面上最下方的傳送按鈕）
            val sendBtn = waitNode(svc, 4000, pickLast = true) { n -> SEND_LABELS.any { it.equals(n.label(), ignoreCase = true) } }
                ?: return "找不到「傳送」按鈕（LINE 畫面可能改版）"
            if (!click(svc, sendBtn)) return "無法按下傳送"
            Thread.sleep(2500)
            return null
        } catch (e: Exception) {
            return "操作 LINE 時發生錯誤：${e.message}"
        } finally {
            svc.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME)
        }
    }

    private fun AccessibilityNodeInfo.label(): String =
        (text?.toString() ?: contentDescription?.toString() ?: "").trim()

    private fun waitFor(timeoutMs: Long, cond: () -> Boolean): Boolean {
        val end = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < end) {
            if (runCatching(cond).getOrDefault(false)) return true
            Thread.sleep(300)
        }
        return false
    }

    private fun waitNode(svc: AccessibilityService, timeoutMs: Long, pickLast: Boolean = false, pred: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        var found: AccessibilityNodeInfo? = null
        waitFor(timeoutMs) {
            val all = findAll(svc, pred)
            found = if (pickLast) all.maxByOrNull { bottomOf(it) } else all.firstOrNull()
            found != null
        }
        return found
    }

    private fun findFirst(svc: AccessibilityService, pred: (AccessibilityNodeInfo) -> Boolean) = findAll(svc, pred).firstOrNull()

    private fun findAll(svc: AccessibilityService, pred: (AccessibilityNodeInfo) -> Boolean): List<AccessibilityNodeInfo> {
        val out = mutableListOf<AccessibilityNodeInfo>()
        val roots = svc.windows.mapNotNull { it.root }.ifEmpty { listOfNotNull(svc.rootInActiveWindow) }
        for (root in roots) {
            if (root.packageName != LINE_PKG) continue
            val stack = ArrayDeque<AccessibilityNodeInfo>().apply { add(root) }
            while (stack.isNotEmpty()) {
                val n = stack.removeLast()
                if (n.isVisibleToUser && pred(n)) out.add(n)
                for (i in 0 until n.childCount) n.getChild(i)?.let { stack.add(it) }
            }
        }
        return out
    }

    private fun bottomOf(n: AccessibilityNodeInfo): Int = Rect().also { n.getBoundsInScreen(it) }.bottom

    /** 點擊：往上找可點擊的父元件；都沒有就直接在元件中心點模擬手指點一下 */
    private fun click(svc: AccessibilityService, node: AccessibilityNodeInfo): Boolean {
        var n: AccessibilityNodeInfo? = node
        while (n != null) {
            if (n.isClickable && n.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true
            n = n.parent
        }
        val r = Rect().also { node.getBoundsInScreen(it) }
        if (r.isEmpty) return false
        val path = Path().apply { moveTo(r.exactCenterX(), r.exactCenterY()) }
        val gesture = GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, 80)).build()
        return svc.dispatchGesture(gesture, null, null)
    }
}
