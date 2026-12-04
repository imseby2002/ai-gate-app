package com.aigate.phonerelay

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** 呼叫 AI-GATE 伺服器的手機中繼 API（/api/phone-relay 底下；只用系統內建的 HttpURLConnection 與 org.json，不需額外套件） */
object Api {
    class ApiError(val status: Int, message: String) : Exception(message)

    fun post(server: String, path: String, token: String?, body: JSONObject = JSONObject()): JSONObject {
        val conn = URL(server.trimEnd('/') + path).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = 15_000
            conn.readTimeout = 20_000
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            if (!token.isNullOrBlank()) conn.setRequestProperty("Authorization", "Bearer $token")
            conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
            if (status !in 200..299) throw ApiError(status, json.optString("error", "HTTP $status"))
            return json
        } finally {
            conn.disconnect()
        }
    }

    /** 配對：用網頁產生的配對碼換取裝置 token */
    fun pair(server: String, code: String, deviceName: String): String {
        val res = post(server, "/api/phone-relay/pair", null, JSONObject().put("code", code).put("device_name", deviceName))
        return res.getString("token")
    }

    data class Job(val id: String, val app: String, val chatName: String, val text: String)

    fun claim(server: String, token: String): List<Job> {
        val arr = post(server, "/api/phone-relay/jobs/claim", token).optJSONArray("jobs") ?: return emptyList()
        return (0 until arr.length()).map {
            val o = arr.getJSONObject(it)
            Job(o.getString("id"), o.optString("app", "line"), o.getString("chat_name"), o.getString("text"))
        }
    }

    fun report(server: String, token: String, jobId: String, error: String?) {
        val body = JSONObject().put("ok", error == null)
        if (error != null) body.put("error", error)
        post(server, "/api/phone-relay/jobs/$jobId", token, body)
    }
}
