package app.loom.android

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.view.View
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import app.loom.engine.await
import app.loom.engine.parseContentDispositionFilename
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.TimeUnit

/**
 * Loom's own web page in a WebView: signed in with the device token (the
 * web-login link), links to other sites open in the browser, and when Loom
 * can't be reached the app shows its offline screen and retries by itself.
 */
@SuppressLint("SetJavaScriptEnabled")
class LoomWeb(
    context: Context,
    private val app: LoomApp,
    private val scope: CoroutineScope,
    private val events: Events,
) {
    interface Events {
        fun onDownload(path: String, name: String)
        fun onFileChooser(callback: ValueCallback<Array<Uri>>, multiple: Boolean): Boolean
        fun onFullscreen(view: View?)
    }

    val server = app.config.serverUrl!!.trimEnd('/')
    private val serverUri = Uri.parse(server)
    val view = WebView(context)

    private fun isSameOrigin(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val u = Uri.parse(url)
        val uPort = if (u.port != -1) u.port else if (u.scheme == "https") 443 else if (u.scheme == "http") 80 else -1
        val sPort = if (serverUri.port != -1) serverUri.port else if (serverUri.scheme == "https") 443 else if (serverUri.scheme == "http") 80 else -1
        return u.scheme.equals(serverUri.scheme, ignoreCase = true) &&
            u.host.equals(serverUri.host, ignoreCase = true) &&
            uPort == sPort
    }

    /**
     * What the screen shows: the WebView filling a plain container. A WebView
     * laid out with "wrap content" (Compose's default) sizes the page's small
     * viewport (CSS svh, which Loom's layout uses) from its content: 0.
     */
    val container = android.widget.FrameLayout(context).apply {
        addView(view, android.widget.FrameLayout.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.MATCH_PARENT))
    }
    val bridge = Bridge(view, server) { req -> requests.value = req }

    /** The page's last request, for the activity to act on. */
    val requests = MutableStateFlow<PageRequest?>(null)
    val loading = MutableStateFlow(true)
    /** Loom isn't answering: the offline screen is up. */
    val offline = MutableStateFlow(false)
    /** The approval page is open (pairing): the page isn't Loom's app yet. */
    var pairing = false

    private var lastUrl: String = "$server/files"
    private var loggingIn = 0L
    private var retry: Job? = null
    private val health = OkHttpClient.Builder().callTimeout(5, TimeUnit.SECONDS).build()

    init {
        CookieManager.getInstance().setAcceptCookie(true)
        with(view.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            builtInZoomControls = false
            setSupportMultipleWindows(true)
            userAgentString = "$userAgentString LoomAndroid/${BuildConfig.VERSION_NAME}"
        }
        view.isVerticalScrollBarEnabled = false
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        bridge.install()
        view.webViewClient = Client()
        view.webChromeClient = Chrome()
        view.setDownloadListener { url, _, disposition, _, _ ->
            val u = Uri.parse(url)
            val gdMatch = Regex("^/api/gdrive/accounts/([A-Za-z0-9_-]+)/files/([A-Za-z0-9_-]+)/serve$").matchEntire(u.path.orEmpty())
            val dispName = parseContentDispositionFilename(disposition)
            if (isSameOrigin(url) && u.path == "/api/files/serve") {
                val path = u.getQueryParameter("path") ?: return@setDownloadListener
                events.onDownload(path, dispName ?: path.substringAfterLast('/'))
            } else if (isSameOrigin(url) && gdMatch != null) {
                val acc = gdMatch.groupValues[1]
                val fid = gdMatch.groupValues[2]
                val exportMime = u.getQueryParameter("exportMime")
                val dlPath = if (!exportMime.isNullOrEmpty()) "gdrive://$acc/$fid?exportMime=${Uri.encode(exportMime)}" else "gdrive://$acc/$fid"
                events.onDownload(dlPath, dispName ?: "drive-download")
            } else {
                openOutside(url)
            }
        }
    }

    fun load(url: String = lastUrl) {
        lastUrl = url
        view.loadUrl(url)
    }

    /** Open Loom at a folder (e.g. "Show in Loom"). */
    fun openFolder(path: String) {
        val url = "$server/files" + (if (path.isEmpty()) "" else "/" + path.split('/').joinToString("/") { Uri.encode(it) })
        if (offline.value) lastUrl = url else bridge.navigate(path).also { if (!isSameOrigin(view.url)) load(url) }
    }

    fun reload() {
        offline.value = false
        if (view.url.isNullOrEmpty() || view.url == "about:blank") load() else view.reload()
    }

    /** Ask Loom's loaded web page to re-fetch folder/device state without full navigation. */
    fun triggerRefresh() {
        view.post {
            if (!pairing && isSameOrigin(view.url)) {
                view.evaluateJavascript("window.dispatchEvent(new Event('loom-refresh'))", null)
            }
        }
    }

    private fun openOutside(url: String) {
        val scheme = Uri.parse(url).scheme?.lowercase()
        if (scheme != "http" && scheme != "https") return
        runCatching { view.context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }

    /** Sign the web view in with the device token, then go on to [next]. */
    private fun webLogin(next: String) {
        val e = app.engine.value ?: return
        if (System.currentTimeMillis() - loggingIn < 30_000) return
        loggingIn = System.currentTimeMillis()
        scope.launch {
            try {
                val path = e.api.webLogin()
                android.util.Log.i("LoomPage", "web-login link for $next")
                val sep = if (path.contains('?')) '&' else '?'
                val nextPath = Uri.parse(next).let { it.encodedPath + (it.encodedQuery?.let { q -> "?$q" } ?: "") }
                view.loadUrl("$server$path${sep}next=${Uri.encode(nextPath)}")
            } catch (ex: Exception) {
                android.util.Log.w("LoomPage", "web-login failed: $ex")
                failed(next)
            }
        }
    }

    /** A page didn't load: is Loom down, or was it just that page? */
    private fun failed(url: String) {
        if (pairing) return
        scope.launch {
            if (healthy()) return@launch
            lastUrl = url.takeIf { isSameOrigin(it) && !it.contains("/api/") } ?: lastUrl
            offline.value = true
            retry?.cancel()
            retry = scope.launch {
                while (offline.value) {
                    delay(3000)
                    if (healthy()) {
                        offline.value = false
                        load(lastUrl)
                    }
                }
            }
        }
    }

    suspend fun healthy(): Boolean = try {
        health.newCall(Request.Builder().url("$server/api/health").build()).await().use { it.isSuccessful }
    } catch (e: Exception) {
        false
    }

    private inner class Client : WebViewClient() {
        private fun redactUrl(raw: String): String = raw.substringBefore('?').substringBefore('#')

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (request.isForMainFrame) android.util.Log.i("LoomPage", "navigate ${if (request.isRedirect) "(redirect) " else ""}${redactUrl(url)}")
            if (isSameOrigin(url)) return false
            if (url.startsWith("loom://")) return true
            openOutside(url)
            return true
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            loading.value = true
            android.util.Log.i("LoomPage", "start ${redactUrl(url)}")
            bridge.pageStarted()
            // Loom asks to sign in: the device token does that.
            val path = Uri.parse(url).path.orEmpty()
            if (!pairing && isSameOrigin(url) && path == "/login") {
                val rawNext = Uri.parse(url).getQueryParameter("next")
                val next = if (rawNext != null && Regex("^/(?![/\\\\])").containsMatchIn(rawNext)) rawNext else "/files"
                webLogin("$server$next")
            }
        }

        override fun onPageFinished(view: WebView, url: String) {
            android.util.Log.i("LoomPage", "loaded ${redactUrl(url)}")
            if (BuildConfig.DEBUG) view.evaluateJavascript(DIAGNOSE, null)
            loading.value = false
            if (isSameOrigin(url) && !url.contains("/login") && !pairing) lastUrl = url
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            android.util.Log.w("LoomPage", "error ${error.errorCode} ${error.description} for ${redactUrl(request.url.toString())}")
            if (request.isForMainFrame) failed(request.url.toString())
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (request.isForMainFrame && (response.statusCode >= 500 || response.statusCode == 404)) failed(request.url.toString())
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onConsoleMessage(message: android.webkit.ConsoleMessage): Boolean {
            android.util.Log.i("LoomPage", "${message.messageLevel()}: ${message.message()} (${message.sourceId()}:${message.lineNumber()})")
            return true
        }

        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: android.os.Message?): Boolean {
            if (!isUserGesture || resultMsg == null) return false
            val transport = resultMsg.obj as? WebView.WebViewTransport ?: return false
            val tmp = WebView(view.context)
            var cleaned = false
            val cleanup = {
                if (!cleaned) {
                    cleaned = true
                    runCatching { tmp.destroy() }
                }
            }
            tmp.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(w: WebView, request: WebResourceRequest): Boolean {
                    openOutside(request.url.toString())
                    cleanup()
                    return true
                }

                override fun onPageStarted(w: WebView, url: String, favicon: Bitmap?) {
                    openOutside(url)
                    cleanup()
                }
            }
            view.postDelayed({ cleanup() }, 5_000)
            transport.webView = tmp
            resultMsg.sendToTarget()
            return true
        }

        override fun onShowFileChooser(webView: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean =
            events.onFileChooser(callback, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)

        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            fullscreenCallback = callback
            events.onFullscreen(view)
        }

        override fun onHideCustomView() {
            fullscreenCallback = null
            events.onFullscreen(null)
        }
    }

    private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null

    companion object {
        /** Debug builds: what the page managed to load, in the log a few seconds later. */
        private const val DIAGNOSE = """setTimeout(() => console.log("DIAG " + JSON.stringify({
  url: location.pathname, ready: document.readyState, text: document.body ? document.body.innerText.length : -1,
  chrome: (navigator.userAgent.match(/Chrome\/[\d.]+/) || [""])[0],
  invisible: Array.from(document.querySelectorAll("body *")).filter((e) => getComputedStyle(e).opacity === "0").map((e) => e.tagName + "." + String(e.className).slice(0, 60)).slice(0, 8),
  main: (() => { const m = document.querySelector("main"); if (!m) return null; const r = m.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height), getComputedStyle(m).opacity, getComputedStyle(m).visibility]; })(),
  size: [innerWidth, innerHeight, document.documentElement.scrollHeight, scrollY],
  scripts: performance.getEntriesByType("resource").filter((r) => r.initiatorType === "script" || r.initiatorType === "fetch")
    .map((r) => r.name.split("/").pop().slice(0, 40) + ":" + Math.round(r.duration) + "ms:" + r.transferSize).slice(0, 40),
})), 8000)"""
    }

    fun pauseMedia() {
        view.evaluateJavascript(
            "document.querySelectorAll('video,audio').forEach((m)=>{try{m.pause()}catch{}});window.dispatchEvent(new Event('loom-app-hidden'));",
            null,
        )
    }

    fun exitFullscreen(): Boolean {
        val cb = fullscreenCallback ?: return false
        cb.onCustomViewHidden()
        fullscreenCallback = null
        events.onFullscreen(null)
        return true
    }
}
