package app.loom.engine

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class UnitTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test
    fun safeNames() {
        assertEquals("a_b_.txt", safeLocalName("a:b?.txt"))
        assertEquals("trail", safeLocalName("trail. "))
        assertEquals("ok name.jpg", safeLocalName("ok name.jpg"))
    }

    @Test
    fun isoDates() {
        assertEquals(0L, parseIsoMs("1970-01-01T00:00:00.000Z"))
        assertEquals(1_600_000_000_000L, parseIsoMs("2020-09-13T12:26:40.000Z"))
        assertEquals(0L, parseIsoMs(null))
    }

    @Test
    fun walksFoldersWithStructure() {
        val root = File(tmp.root, "Trip")
        File(root, "day 1").mkdirs()
        File(root, "empty").mkdirs()
        File(root, "day 1/a.jpg").writeText("aaa")
        File(root, "b.jpg").writeText("bb")
        File(root, "Thumbs.db").writeText("x")
        val items = mutableListOf<NewItem>()
        JvmFiles().walk(UploadSource(root.path), "Trip") { items += it }
        assertEquals(
            listOf(Triple("dir", "Trip/empty", 0L), Triple("file", "Trip/b.jpg", 2L), Triple("file", "Trip/day 1/a.jpg", 3L)),
            items.map { Triple(it.kind, it.remotePath, it.size) }.sortedBy { it.first + it.second },
        )
    }

    @Test
    fun theQueueSurvivesARestart() {
        val db = File(tmp.root, "q.db")
        var s = Store.open(db)
        val id = s.createBatch(Direction.Upload, "Trip", "Photos", null, OnConflict.Ask)
        s.insertItems(id, OnConflict.Ask, listOf(NewItem("file", "/a", "Trip/a.jpg", 10, 1, null), NewItem("file", "/b", "Trip/b.jpg", 20, 1, OnConflict.Replace)))
        s.setBatchState(id, "active")
        assertEquals(1, s.checking(id, 10).size) // the undecided one waits for the name check
        val picked = s.pick(5, emptyList())
        assertEquals(listOf("Trip/b.jpg"), picked.map { it.remotePath })
        s.setState(picked[0].id, ItemState.Running)
        s.close()
        s = Store.open(db)
        // What was running is queued again.
        assertEquals(ItemState.Queued, s.getItem(picked[0].id)!!.state)
        val t = s.totals()
        assertEquals(30L, t.bytesTotal)
        assertTrue(s.batches(false).single().title == "Trip")
        s.close()
    }

    @Test
    fun remoteBatchIdAndPauseSingleBatchWorkCleanly() {
        val db = File(tmp.root, "b.db")
        val s = Store.open(db)
        val b1 = s.createBatch(Direction.Upload, "One", "Dest", null, OnConflict.KeepBoth)
        val b2 = s.createBatch(Direction.Upload, "Two", "Dest", null, OnConflict.KeepBoth)
        val remote1 = s.batchRemoteId(b1)!!
        assertTrue(remote1.startsWith("mob-"))
        s.setBatchState(b1, "active")
        s.setBatchState(b2, "active")
        s.insertItems(b1, OnConflict.KeepBoth, listOf(NewItem("file", "/1", "One/a.txt", 10, 1, null)))
        s.insertItems(b2, OnConflict.KeepBoth, listOf(NewItem("file", "/2", "Two/b.txt", 20, 1, null)))
        val item1 = s.pick(5, emptyList()).first { it.batchId == b1 }
        s.setSession(item1.id, "sess-1")
        s.setPaused(null, true)
        assertTrue(s.batches(true).all { it.paused })
        s.setPaused(b1, false)
        val viewMap = s.batches(true).associateBy { it.id }
        assertTrue(!viewMap[b1]!!.paused && viewMap[b2]!!.paused)
        val (sessions, r) = s.batchSessionsAndRemoteId(b1)
        assertEquals(listOf("sess-1"), sessions)
        assertEquals(remote1, r)
        s.close()
    }

    @Test
    fun driveTargetParsingAndValidation() {
        val t = DriveTarget.parse("gdrive://acc_123/folder-abc")!!
        assertEquals("acc_123", t.accountId)
        assertEquals("folder-abc", t.folderId)
        assertEquals("gdrive://acc_123/folder-abc", t.toUri())

        val root = DriveTarget.parse("gdrive://acc_123")!!
        assertEquals("root", root.folderId)

        assertTrue(DriveTarget.parse("Photos/2026") == null)
        assertTrue(DriveTarget.parse("gdrive://") == null)
        assertTrue(DriveTarget.parse("gdrive://bad\$id/root") == null)
        assertTrue(DriveTarget.parse("gdrive://acc/a/b") == null)
        assertTrue(DriveTarget.parse("gdrive://../root") == null)
        assertTrue(DriveTarget.parse("gdrive://acc/..") == null)
    }

    @Test
    fun downloadEndpointHandlesLocalAndGDrive() {
        assertEquals("/api/files/serve?path=Photos%2Fa%20b.jpg&download=1", Api.downloadEndpoint("Photos/a b.jpg"))
        assertEquals(
            "/api/gdrive/accounts/acc_1/files/file_2/serve?download=1",
            Api.downloadEndpoint("gdrive://acc_1/file_2"),
        )
        assertEquals(
            "/api/gdrive/accounts/acc_1/files/doc_3/serve?download=1&exportMime=application%2Fpdf",
            Api.downloadEndpoint("gdrive://acc_1/doc_3?exportMime=application%2Fpdf"),
        )
        assertEquals(
            "/api/gdrive/accounts/acc_1/files/doc_3/serve?download=1&exportMime=application%2Fpdf",
            Api.downloadEndpoint("gdrive://acc_1/doc_3?exportMime=application/pdf&extra=1"),
        )
        var rejected = false
        try {
            Api.downloadEndpoint("gdrive://../admin/files")
        } catch (_: LoomException.Permanent) {
            rejected = true
        }
        assertTrue(rejected)
        assertEquals("_CON", safeLocalName("CON"))
        assertEquals("_nul.txt", safeLocalName("nul.txt"))
        val longName = "a".repeat(260) + ".mp4"
        val safeLong = safeLocalName(longName)
        assertTrue(safeLong.toByteArray(Charsets.UTF_8).size <= 240)
        assertTrue(safeLong.endsWith(".mp4"))
    }

    @Test
    fun parsesContentDispositionAndPersistsDownloadMeta() {
        assertEquals(
            "café + 1.jpg",
            parseContentDispositionFilename("""attachment; filename="caf_.jpg"; filename*=UTF-8''caf%C3%A9%20%2B%201.jpg"""),
        )
        assertEquals(
            "report (final).pdf",
            parseContentDispositionFilename("""attachment; filename="report (final).pdf""""),
        )
        assertEquals(
            "evil_name_.exe",
            parseContentDispositionFilename("""attachment; filename="ignored.txt"; filename*=UTF-8''../../evil:name?.exe"""),
        )
        assertEquals(
            "_CON.txt",
            parseContentDispositionFilename("""attachment; filename="CON.txt""""),
        )
        assertEquals(null, parseContentDispositionFilename("""attachment; filename="..""""))
        assertEquals("Download/Loom/photo.jpg", replaceFileName("Download/Loom/loom-abc123.lmenc", "photo.jpg"))

        val db = File(tmp.root, "dm.db")
        val s = Store.open(db)
        val b = s.createBatch(Direction.Download, "loom-abc123.lmenc", "gdrive://acc_1", "Download/Loom", OnConflict.KeepBoth)
        s.insertItems(b, OnConflict.KeepBoth, listOf(NewItem("file", "Download/Loom/loom-abc123.lmenc", "gdrive://acc_1/file_9", 0, 0, OnConflict.KeepBoth)))
        val item = s.items(b, 0, 10).single()
        s.setDownloadMeta(item.id, b, "vacation.jpg", encrypted = true)
        assertEquals("vacation.jpg", s.batchInfo(b)!!.title)
        val updated = s.items(b, 0, 10).single()
        assertEquals("vacation.jpg", updated.displayName)
        assertTrue(updated.encrypted)
        s.addActiveMs(b, 4200L)
        s.addActiveMs(b, 800L)
        assertEquals(5000L, s.batches(true).single { it.id == b }.activeMs)
        s.close()
    }

    @Test
    fun phase4SecurityAndBidiChecks() {
        assertEquals("report.pdf", safeLocalName("rep\u202E\u200Eort.pdf"))
        assertEquals(
            "/api/gdrive/accounts/acc_1/files/doc_4/serve?download=1&exportMime=application%2Fvnd.custom%2Bxml",
            Api.downloadEndpoint("gdrive://acc_1/doc_4?exportMime=application/vnd.custom+xml"),
        )
        val api = Api(ServerConfig("https://loom.example.com", "tok"), "LoomTest/1.0")
        var rejected = false
        try {
            api.setLan(LanConfig("http://192.168.1.5:8443", "invalid"))
        } catch (_: LoomException.Permanent) {
            rejected = true
        }
        assertTrue(rejected)
    }
}
