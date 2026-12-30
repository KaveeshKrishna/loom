package app.loom.android

import android.Manifest
import android.content.Intent
import android.graphics.Bitmap
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import app.loom.engine.OnConflict
import app.loom.engine.UploadRequest
import app.loom.engine.UploadSource
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.random.Random

/*
 * The app on a real (emulated) phone or tablet against the test Loom
 * (tests/stack, reached through `adb reverse`): sign in with a pairing code,
 * see Loom, upload a file, and screenshots of every screen in light and
 * dark for review. CI passes -Pandroid.testInstrumentationRunnerArguments.loomTestUrl=…
 * Driven through UI Automator, like a person would, so the app runs with
 * its real frame clock (a Compose test rule would freeze it between steps).
 */
@RunWith(AndroidJUnit4::class)
class AppTest {
    private lateinit var scenario: ActivityScenario<MainActivity>

    private val instr = InstrumentationRegistry.getInstrumentation()
    private val device = UiDevice.getInstance(instr)
    private val app get() = instr.targetContext.applicationContext as LoomApp
    private val base = InstrumentationRegistry.getArguments().getString("loomTestUrl").orEmpty()
    private val http = OkHttpClient()
    private val json = "application/json".toMediaType()
    private val kind = if (instr.targetContext.resources.configuration.smallestScreenWidthDp >= 600) "tablet" else "phone"

    private fun shot(name: String) {
        Thread.sleep(1200)
        instr.waitForIdleSync()
        val bmp: Bitmap = instr.uiAutomation.takeScreenshot() ?: return
        val dir = File(instr.targetContext.getExternalFilesDir(null), "screens").apply { mkdirs() }
        val file = File(dir, "api${Build.VERSION.SDK_INT}-$kind-$name.png")
        FileOutputStream(file).use { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }
        // Somewhere the test run's uninstall doesn't delete, for CI to collect.
        device.executeShellCommand("mkdir -p /data/local/tmp/loom-screens")
        device.executeShellCommand("cp ${file.path} /data/local/tmp/loom-screens/")
    }

    private fun post(path: String, body: String, headers: Map<String, String> = emptyMap()) =
        http.newCall(Request.Builder().url("$base$path").post(body.toRequestBody(json)).apply { headers.forEach { (k, v) -> header(k, v) } }.build()).execute()

    /** Signed in as the test stack's Owner (set up on first use). */
    private fun ownerCookie(): String {
        val setup = http.newCall(Request.Builder().url("$base/api/setup").build()).execute().use { Json.parseToJsonElement(it.body!!.string()).jsonObject }
        if (setup["needsSetup"]?.jsonPrimitive?.contentOrNull == "true") {
            post("/api/setup", """{"name":"Alex","email":"owner@loom.test","password":"owner-password-123"}""").close()
        }
        post("/api/auth/sign-in/email", """{"email":"owner@loom.test","password":"owner-password-123"}""", mapOf("origin" to base)).use { res ->
            assertTrue("sign-in ${res.code}", res.isSuccessful)
            return res.headers("set-cookie").joinToString("; ") { it.substringBefore(';') }
        }
    }

    private fun open(action: String) {
        scenario.onActivity { it.startActivity(Intent(it, MainActivity::class.java).setAction(action)) }
        Thread.sleep(800)
    }

    private fun waitFor(what: String, ms: Long, f: () -> Boolean) {
        val until = System.currentTimeMillis() + ms
        while (!f()) {
            if (System.currentTimeMillis() > until) throw AssertionError("timed out waiting for $what")
            Thread.sleep(250)
        }
    }

    private fun dismissSystemAnr() {
        if (device.hasObject(By.textContains("isn't responding"))) {
            val waitBtn = device.findObject(By.text("Wait"))
            val closeBtn = device.findObject(By.text("Close app"))
            // Closing Pixel Launcher clears launcher ANRs faster than waiting on CI software emulators.
            if (device.hasObject(By.textContains("Launcher")) && closeBtn != null) {
                closeBtn.click()
            } else if (waitBtn != null) {
                waitBtn.click()
            } else {
                closeBtn?.click()
            }
            Thread.sleep(600)
        }
    }

    private fun find(text: String, ms: Long = 20_000): UiObject2 {
        val until = System.currentTimeMillis() + ms
        while (System.currentTimeMillis() < until) {
            dismissSystemAnr()
            val obj = device.findObject(By.text(text))
            if (obj != null) return obj
            Thread.sleep(300)
        }
        shot("failed")
        throw AssertionError("\"$text\" didn't appear")
    }

    private fun findWebView(root: View): WebView? {
        if (root is WebView) return root
        if (root is ViewGroup) {
            for (i in 0 until root.childCount) {
                findWebView(root.getChildAt(i))?.let { return it }
            }
        }
        return null
    }

    /**
     * Chrome 124 WebView on the API 35 Pixel Tablet emulator occasionally drops its
     * inner DOM subtree from UI Automator's accessibility dump even after rendering
     * the page. Fall back to checking document.body.innerText directly on the WebView.
     */
    private fun webViewShowsText(text: String, ms: Long): Boolean {
        val literal = JsonPrimitive(text).toString()
        val js = "(document.body && document.body.innerText || '').includes($literal)"
        val until = System.currentTimeMillis() + ms
        while (System.currentTimeMillis() < until) {
            dismissSystemAnr()
            if (device.hasObject(By.textContains(text))) return true
            val latch = CountDownLatch(1)
            val found = AtomicBoolean(false)
            scenario.onActivity { activity ->
                val webView = findWebView(activity.window.decorView)
                if (webView == null) {
                    latch.countDown()
                } else {
                    webView.evaluateJavascript(js) { res ->
                        found.set(res == "true")
                        latch.countDown()
                    }
                }
            }
            latch.await(5, TimeUnit.SECONDS)
            if (found.get()) return true
            Thread.sleep(500)
        }
        return false
    }

    private fun type(text: String) {
        val field = device.wait(Until.findObject(By.clazz("android.widget.EditText")), 10_000) ?: throw AssertionError("no text field")
        field.click()
        field.text = text
    }

    @Test
    fun signInUploadAndEveryScreen() {
        assumeTrue("no test Loom given", base.isNotEmpty())
        if (Build.VERSION.SDK_INT >= 33) instr.uiAutomation.grantRuntimePermission(instr.targetContext.packageName, Manifest.permission.POST_NOTIFICATIONS)
        device.executeShellCommand("cmd uimode night no")
        val cookie = ownerCookie()
        val folder = "Android test %04x".format(Random.nextInt(0xffff))
        post("/api/fs/mkdir", """{"parentPath":"","name":"$folder"}""", mapOf("cookie" to cookie)).close()
        post("/api/fs/mkdir", """{"parentPath":"$folder","name":"Holiday photos"}""", mapOf("cookie" to cookie)).close()

        scenario = ActivityScenario.launch(MainActivity::class.java)
        find("Welcome to Loom")
        shot("1-welcome")
        type(base)
        find("Continue").click()
        find("Use a pairing code")
        shot("2-sign-in")
        find("Use a pairing code").click()
        val code = post("/api/devices/codes", "{}", mapOf("cookie" to cookie)).use { Json.parseToJsonElement(it.body!!.string()).jsonObject["code"]!!.jsonPrimitive.content }
        find("Pairing code")
        type(code)
        shot("3-code")
        if (device.wait(Until.findObject(By.text("Sign in")), 2_000) == null) {
            device.pressBack()
        }
        find("Sign in").click()
        try {
            waitFor("signing in", 45_000) { app.config.signedIn && app.engine.value != null }
        } catch (e: AssertionError) {
            shot("failed")
            throw e
        }

        // An emulator image with a WebView too old for Loom gets the "update it" screen instead.
        val oldWebView = WebViewCheck.tooOld(instr.targetContext)
        if (oldWebView != null) find("Update Android System WebView")
        // Loom's own page, signed in through the device token, showing the test folder.
        val shown = oldWebView != null ||
            device.wait(Until.hasObject(By.textContains(folder)), 30_000) ||
            webViewShowsText(folder, 30_000)
        shot("4-loom")
        device.dumpWindowHierarchy(File(instr.targetContext.getExternalFilesDir(null), "loom-page.xml"))
        device.executeShellCommand("cp ${instr.targetContext.getExternalFilesDir(null)}/loom-page.xml /data/local/tmp/loom-screens/api${Build.VERSION.SDK_INT}-$kind-page.xml")
        assertTrue("Loom's page doesn't show the folder \"$folder\"", shown)

        // An upload through the app's engine, checked on the server.
        val f = File(instr.targetContext.cacheDir, "hello from android.txt").apply { writeText("Hello from the Loom app") }
        val engine = app.engine.value!!
        engine.upload(UploadRequest("$folder/Holiday photos", listOf(UploadSource(f.path)), OnConflict.KeepBoth))
        waitFor("the upload", 60_000) {
            http.newCall(Request.Builder().url("$base/api/files?path=" + java.net.URLEncoder.encode("$folder/Holiday photos", "UTF-8")).header("cookie", cookie).build()).execute().use { res ->
                Json.parseToJsonElement(res.body!!.string()).jsonObject["children"]!!.jsonArray.any { it.jsonObject["name"]?.jsonPrimitive?.contentOrNull == "hello from android.txt" }
            }
        }

        open(MainActivity.ACTION_TRANSFERS)
        shot("5-transfers")
        open(MainActivity.ACTION_SETTINGS)
        shot("6-settings")

        device.executeShellCommand("cmd uimode night yes")
        Thread.sleep(1500)
        shot("7-settings-dark")
        open(MainActivity.ACTION_TRANSFERS)
        shot("8-transfers-dark")
        device.pressBack()
        Thread.sleep(2500)
        shot("9-loom-dark")
        device.executeShellCommand("cmd uimode night no")
    }
}
