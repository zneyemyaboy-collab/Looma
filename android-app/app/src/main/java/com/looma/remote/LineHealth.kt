package com.looma.remote

import android.os.SystemClock
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

internal data class LineHealth(val lineId: String, val latencyMs: Long, val authRequired: Boolean)

private val temporaryHost = Regex("""\.(trycloudflare\.com|(?:(?:run|a\.free|free)\.)?pinggy(?:-free)?\.(?:link|net|io)|lhr\.life|localhost\.run)(?::\d+)?$""", RegexOption.IGNORE_CASE)

internal fun linePriority(profile: ConnectionProfile): Int = when {
    profile.kind == "lan" -> 0
    temporaryHost.containsMatchIn(profile.origin) -> 2
    else -> 1
}

internal fun lineKind(profile: ConnectionProfile): String = when (linePriority(profile)) {
    0 -> "局域网"
    2 -> "临时公网"
    else -> if (profile.origin.startsWith("https://")) "固定公网" else "自定义"
}

internal fun probeLine(profile: ConnectionProfile): LineHealth? {
    val start = SystemClock.elapsedRealtime()
    val connection = try {
        URL(profile.origin + "/health?lite=1").openConnection() as HttpURLConnection
    } catch (_: Exception) {
        return null
    }
    return try {
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 2_500
        connection.readTimeout = 2_500
        connection.useCaches = false
        connection.setRequestProperty("X-Pinggy-No-Screen", "1")
        if (connection.responseCode != 200) return null
        val body = connection.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
            val buffer = CharArray(4_096)
            var count = 0
            while (count < buffer.size) {
                val n = reader.read(buffer, count, buffer.size - count)
                if (n < 0) break
                count += n
            }
            if (count == buffer.size) return null
            String(buffer, 0, count)
        }
        val health = JSONObject(body)
        if (!health.optBoolean("ok") || health.optString("service") != "agent-control") return null
        LineHealth(health.optString("lineId"), SystemClock.elapsedRealtime() - start, health.optBoolean("authRequired"))
    } catch (_: Exception) {
        null
    } finally {
        connection.disconnect()
    }
}
