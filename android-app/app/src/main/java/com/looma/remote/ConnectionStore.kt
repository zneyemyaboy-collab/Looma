package com.looma.remote

import android.content.Context
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject

data class ConnectionProfile(
    val id: String,
    val label: String,
    val origin: String,
    val connectUrl: String,
    val kind: String, // "lan" | "tunnel" | "custom"
    val updatedAt: Long
)

class ConnectionStore(context: Context) {
    private val prefs = context.getSharedPreferences("looma_connections_v1", Context.MODE_PRIVATE)

    fun loadProfiles(): MutableList<ConnectionProfile> {
        val raw = prefs.getString(KEY_PROFILES, "[]") ?: "[]"
        val result = mutableListOf<ConnectionProfile>()
        try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val id = obj.optString("id").trim()
                val origin = obj.optString("origin").trim()
                if (id.isEmpty() || origin.isEmpty()) continue
                result.add(
                    ConnectionProfile(
                        id = id,
                        label = obj.optString("label", origin),
                        origin = origin,
                        connectUrl = obj.optString("connectUrl", "$origin/m"),
                        kind = obj.optString("kind", "custom"),
                        updatedAt = obj.optLong("updatedAt", 0L)
                    )
                )
            }
        } catch (_: Exception) {
            // Return empty list if stored JSON is corrupted.
        }
        return result.sortedByDescending { it.updatedAt }.toMutableList()
    }

    fun saveProfiles(profiles: List<ConnectionProfile>) {
        val arr = JSONArray()
        for (p in profiles) {
            val obj = JSONObject()
            obj.put("id", p.id)
            obj.put("label", p.label)
            obj.put("origin", p.origin)
            obj.put("connectUrl", p.connectUrl)
            obj.put("kind", p.kind)
            obj.put("updatedAt", p.updatedAt)
            arr.put(obj)
        }
        prefs.edit().putString(KEY_PROFILES, arr.toString()).apply()
    }

    fun getLineId(profileId: String): String = prefs.getString("line_id_" + profileId, "").orEmpty()

    fun rememberLineId(profileId: String, lineId: String) {
        if (getLineId(profileId) != lineId) {
            prefs.edit().putString("line_id_" + profileId, lineId).apply()
        }
    }

    fun getActiveProfileId(): String = prefs.getString(KEY_ACTIVE_ID, "") ?: ""

    fun setActiveProfileId(id: String) {
        prefs.edit().putString(KEY_ACTIVE_ID, id).apply()
    }

    fun upsertFromUrl(rawInput: String): ConnectionProfile? {
        var cleaned = rawInput.trim()
        if (cleaned.isEmpty()) return null

        // Support looma://pair?url=<encoded>
        if (cleaned.startsWith("looma://", ignoreCase = true)) {
            val inner = Uri.parse(cleaned).getQueryParameter("url")?.trim().orEmpty()
            if (inner.isNotEmpty()) cleaned = inner
        }
        if (!cleaned.startsWith("http://", ignoreCase = true) && !cleaned.startsWith("https://", ignoreCase = true)) {
            cleaned = if (cleaned.matches(Regex("^\\d+\\.\\d+\\.\\d+\\.\\d+(:\\d+)?(/.*)?$"))) {
                "http://$cleaned"
            } else {
                "https://$cleaned"
            }
        }

        val uri = try {
            Uri.parse(cleaned)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase() ?: return null
        val host = uri.host?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null

        val portPart = if (uri.port != -1 && !((scheme == "http" && uri.port == 80) || (scheme == "https" && uri.port == 443))) {
            ":${uri.port}"
        } else {
            ""
        }
        val origin = "$scheme://$host$portPart"
        val kind = classifyHost(host)
        val label = when (kind) {
            "lan" -> "局域网 · $host$portPart"
            "tunnel" -> "公网隧道 · ${host.substringBefore('.')}"
            else -> host
        }
        val connectUrl = if ((uri.path ?: "").startsWith("/connect/")) {
            cleaned
        } else {
            "$origin/m"
        }

        val list = loadProfiles()
        val now = System.currentTimeMillis()
        val id = "${kind}_$origin".hashCode().toUInt().toString(16)
        // Keep only the newest free ephemeral tunnel when replacing same tunnel host, or match exact origin.
        val filtered = list.filterNot { it.origin.equals(origin, ignoreCase = true) }.toMutableList()
        val profile = ConnectionProfile(
            id = id,
            label = label,
            origin = origin,
            connectUrl = connectUrl,
            kind = kind,
            updatedAt = now
        )
        filtered.add(0, profile)
        saveProfiles(filtered.take(12))
        setActiveProfileId(profile.id)
        return profile
    }

    fun deleteProfile(id: String): MutableList<ConnectionProfile> {
        val next = loadProfiles().filterNot { it.id == id }.toMutableList()
        saveProfiles(next)
        if (getActiveProfileId() == id) {
            setActiveProfileId(next.firstOrNull()?.id ?: "")
        }
        return next
    }

    private fun classifyHost(host: String): String {
        if (host == "localhost" || host == "127.0.0.1" ||
            host.startsWith("192.168.") ||
            host.startsWith("10.") ||
            Regex("^172\\.(1[6-9]|2\\d|3[0-1])\\.").containsMatchIn(host) ||
            host.endsWith(".local")
        ) {
            return "lan"
        }
        if (host.contains("trycloudflare.com") ||
            host.contains("pinggy") ||
            host.contains("ngrok") ||
            host.contains("tailscale") ||
            host.contains("ts.net")
        ) {
            return "tunnel"
        }
        return "custom"
    }

    companion object {
        private const val KEY_PROFILES = "profiles_json"
        private const val KEY_ACTIVE_ID = "active_profile_id"
    }
}
