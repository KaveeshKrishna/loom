package app.loom.engine

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException

/** Encoded Drive destination URI stored in existing `remote_dir` queue column (zero DB breakage). */
data class DriveTarget(val accountId: String, val folderId: String) {
    fun toUri(): String = "gdrive://$accountId/$folderId"

    companion object {
        fun parse(remoteDir: String): DriveTarget? {
            if (!remoteDir.startsWith("gdrive://")) return null
            val rest = remoteDir.removePrefix("gdrive://").trim('/')
            val slash = rest.indexOf('/')
            if (slash < 0) {
                return if (rest.isNotEmpty() && isSafeId(rest)) DriveTarget(rest, "root") else null
            }
            val accountId = rest.substring(0, slash)
            val folderId = rest.substring(slash + 1).ifEmpty { "root" }
            if (!isSafeId(accountId) || !isSafeId(folderId)) return null
            return DriveTarget(accountId, folderId)
        }

        private fun isSafeId(s: String): Boolean = s.matches(Regex("^[A-Za-z0-9_.-]{1,128}$"))
    }
}

data class DriveSessionInit(
    val sessionId: String,
    val chunkSize: Long,
    val received: Long,
    val skipped: Boolean = false,
)

data class DriveChunkResult(val done: Boolean, val received: Long)

private val OCTET_MEDIA = "application/octet-stream".toMediaType()
private val JSON_MEDIA = "application/json".toMediaType()

/**
 * Resumable Google Drive uploader backed by Loom's proxy endpoints:
 * - Zero visible temporary files on Google Drive (Google holds uncommitted chunks invisibly).
 * - Exact byte-offset recovery (`308`) across pauses, network drops, and app restarts.
 * - Strict source-file drift checks (`size + mtimeMs`): missing/renamed fails clearly;
 *   modified aborts Google's old buffer (`DELETE`) and restarts cleanly from byte 0.
 * - Best-effort `DELETE` abort when stopped or cancelled after failure.
 */
internal class GDriveUploader(
    private val c: Ctx,
    private val target: DriveTarget,
    private val batchId: String?,
    private val encrypt: Boolean = false,
) {
    suspend fun run(start: Item, onProgress: (Long) -> Unit): String {
        val conflict = when (start.conflict ?: start.policy.wire) {
            "replace" -> "replace"
            "skip" -> "skip"
            else -> "keep"
        }
        var item = start
        var sessionId = item.sessionId
        var chunkSize = 8L shl 20
        var offset = 0L

        while (true) {
            if (c.stop.stopped) throw Stopped()

            // Source-file drift check before starting or resuming every session.
            val now = withContext(Dispatchers.IO) { c.files.stat(item.localPath) }
            if (now.size != item.size || now.mtimeMs != item.mtimeMs) {
                sessionId?.let { runCatching { c.api.gdriveAbortSession(target.accountId, it) } }
                sessionId = null
                c.store.setSession(item.id, null)
                c.store.setSource(item.id, now.size, now.mtimeMs)
                item = item.copy(size = now.size, mtimeMs = now.mtimeMs)
                offset = 0L
                onProgress(0L)
                continue
            }

            if (sessionId == null) {
                val init = c.api.gdriveInitUpload(
                    accountId = target.accountId,
                    parentId = target.folderId,
                    name = item.remotePath.substringAfterLast('/'),
                    size = item.size,
                    lastModified = item.mtimeMs,
                    conflict = conflict,
                    batchId = batchId,
                    encrypt = encrypt,
                )
                if (init.skipped) return item.remotePath
                sessionId = init.sessionId
                chunkSize = init.chunkSize.coerceAtLeast(256L * 1024L)
                offset = init.received
                c.store.setSession(item.id, sessionId)
            } else {
                val state = runCatching { c.api.gdriveSessionOffset(target.accountId, sessionId!!) }.getOrNull()
                if (state == null || state.first == "CANCELLED" || state.first == "FAILED") {
                    sessionId = null
                    c.store.setSession(item.id, null)
                    offset = 0L
                    continue
                }
                if (state.first == "COMPLETED") {
                    onProgress(item.size)
                    return item.remotePath
                }
                offset = state.second
                onProgress(offset)
            }

            if (item.size == 0L) {
                val r = c.api.gdrivePutChunk(target.accountId, sessionId, 0L, ByteArray(0), 0)
                if (r.done) {
                    onProgress(0L)
                    return item.remotePath
                }
            } else {
                while (offset < item.size) {
                    if (c.stop.stopped) throw Stopped()
                    val take = minOf(chunkSize, item.size - offset).toInt()
                    val buf = withContext(Dispatchers.IO) {
                        val b = ByteArray(take)
                        c.files.read(item.localPath, offset, b, take)
                        b
                    }
                    var sent = false
                    for (attempt in 0 until 5) {
                        try {
                            val r = c.api.gdrivePutChunk(target.accountId, sessionId, offset, buf, take)
                            offset = if (r.done) item.size else r.received
                            onProgress(offset)
                            sent = true
                            break
                        } catch (e: Exception) {
                            if (c.stop.stopped) throw Stopped()
                            if (e is LoomException.Permanent || attempt == 4) {
                                if (e is LoomException.Permanent) {
                                    runCatching { c.api.gdriveAbortSession(target.accountId, sessionId!!) }
                                }
                                throw e
                            }
                            delay(700L shl attempt)
                            val probe = runCatching { c.api.gdriveSessionOffset(target.accountId, sessionId!!) }.getOrNull()
                            if (probe != null) {
                                if (probe.first == "COMPLETED") {
                                    offset = item.size
                                    onProgress(offset)
                                    return item.remotePath
                                }
                                if (probe.second >= offset + take) {
                                    offset = probe.second
                                    onProgress(offset)
                                    sent = true
                                    break
                                }
                                offset = probe.second
                            }
                        }
                    }
                    if (!sent) throw LoomException.Transient("Upload retry limit exceeded")
                }
            }
            return item.remotePath
        }
    }
}

suspend fun Api.gdriveInitUpload(
    accountId: String,
    parentId: String,
    name: String,
    size: Long,
    lastModified: Long,
    conflict: String,
    batchId: String?,
    encrypt: Boolean = false,
): DriveSessionInit {
    val body = buildJsonObject {
        put("parentId", JsonPrimitive(parentId))
        put("name", JsonPrimitive(name))
        put("size", JsonPrimitive(size))
        put("lastModified", JsonPrimitive(lastModified))
        put("conflictAction", JsonPrimitive(conflict))
        put("encrypt", JsonPrimitive(encrypt))
        if (batchId != null) put("batchId", JsonPrimitive(batchId))
    }
    val o = jsonCallPublic("POST", "/api/gdrive/accounts/$accountId/upload/sessions", body).jsonObject
    if (o["skipped"]?.jsonPrimitive?.booleanOrNull == true) {
        return DriveSessionInit("", 8L shl 20, size, skipped = true)
    }
    return DriveSessionInit(
        sessionId = o["sessionId"]?.jsonPrimitive?.contentOrNull ?: throw LoomException.Permanent("Missing sessionId"),
        chunkSize = o["chunkSize"]?.jsonPrimitive?.longOrNull ?: (8L shl 20),
        received = o["received"]?.jsonPrimitive?.longOrNull ?: 0L,
    )
}

suspend fun Api.gdriveSessionOffset(accountId: String, sessionId: String): Pair<String, Long> {
    val o = jsonCallPublic("GET", "/api/gdrive/accounts/$accountId/upload/sessions/$sessionId").jsonObject
    val status = o["status"]?.jsonPrimitive?.contentOrNull ?: "ACTIVE"
    val received = o["received"]?.jsonPrimitive?.longOrNull ?: 0L
    return status to received
}

suspend fun Api.gdrivePutChunk(accountId: String, sessionId: String, offset: Long, data: ByteArray, len: Int): DriveChunkResult {
    val res = sendPublic("/api/gdrive/accounts/$accountId/upload/sessions/$sessionId?offset=$offset") { b ->
        b.put(data.toRequestBody(OCTET_MEDIA, 0, len))
    }
    res.use {
        val text = it.body?.string().orEmpty()
        val parsed = runCatching { json.parseToJsonElement(text) }.getOrNull()
        if (!it.isSuccessful) throw Api.classify(it.code, parsed)
        val o = (parsed as? JsonObject) ?: JsonObject(emptyMap())
        return DriveChunkResult(
            done = o["done"]?.jsonPrimitive?.booleanOrNull == true,
            received = o["received"]?.jsonPrimitive?.longOrNull ?: (offset + len),
        )
    }
}

suspend fun Api.gdriveAbortSession(accountId: String, sessionId: String) {
    runCatching { jsonCallPublic("DELETE", "/api/gdrive/accounts/$accountId/upload/sessions/$sessionId") }
}

suspend fun Api.gdriveWipeBatch(accountId: String, batchId: String) {
    jsonCallPublic("POST", "/api/gdrive/accounts/$accountId/upload/wipe", buildJsonObject { put("batchId", JsonPrimitive(batchId)) })
}

suspend fun Api.gdriveMkdir(accountId: String, parentId: String, name: String, batchId: String? = null): String {
    val body = buildJsonObject {
        put("parentId", JsonPrimitive(parentId))
        put("name", JsonPrimitive(name))
        put("ifExists", JsonPrimitive("reuse"))
        if (batchId != null) put("batchId", JsonPrimitive(batchId))
    }
    val o = jsonCallPublic("POST", "/api/gdrive/accounts/$accountId/folders", body).jsonObject
    return o["folder"]?.jsonObject?.get("id")?.jsonPrimitive?.contentOrNull
        ?: throw LoomException.Permanent("Failed to create Drive folder")
}
