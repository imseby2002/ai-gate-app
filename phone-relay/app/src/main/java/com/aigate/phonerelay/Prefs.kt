package com.aigate.phonerelay

import android.content.Context

/** 本機設定：伺服器網址、裝置 token（配對後取得，只存在這支手機）、最近一次狀態訊息 */
object Prefs {
    private const val FILE = "phone_relay"
    const val DEFAULT_SERVER = "https://cs.im-tourist.com"

    private fun sp(ctx: Context) = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun server(ctx: Context): String = sp(ctx).getString("server", DEFAULT_SERVER) ?: DEFAULT_SERVER
    fun setServer(ctx: Context, v: String) = sp(ctx).edit().putString("server", v.trim().trimEnd('/')).apply()

    fun token(ctx: Context): String = sp(ctx).getString("token", "") ?: ""
    fun setToken(ctx: Context, v: String) = sp(ctx).edit().putString("token", v).apply()

    fun deviceName(ctx: Context): String = sp(ctx).getString("device_name", "") ?: ""
    fun setDeviceName(ctx: Context, v: String) = sp(ctx).edit().putString("device_name", v).apply()

    fun lastStatus(ctx: Context): String = sp(ctx).getString("last_status", "") ?: ""
    fun setLastStatus(ctx: Context, v: String) = sp(ctx).edit().putString("last_status", v).apply()
}
