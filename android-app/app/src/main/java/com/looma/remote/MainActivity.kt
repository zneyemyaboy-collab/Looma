package com.looma.remote

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.SurfaceTexture
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.MediaPlayer
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.view.animation.DecelerateInterpolator
import android.view.animation.PathInterpolator
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import org.json.JSONObject
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import kotlin.math.roundToInt

class LoomaJsBridge(
    private val onScan: () -> Unit,
    private val onLines: () -> Unit,
    private val onReload: () -> Unit,
    private val onLabel: () -> String,
    private val onTheme: (Boolean) -> Unit,
    private val onDownload: (String, String) -> Unit,
    private val onRequestNotificationPermission: () -> Unit,
    private val onGetNotificationPermission: () -> String,
    private val onShowNotification: (String) -> Unit
) {
    @JavascriptInterface
    fun openScanner() = onScan()

    @JavascriptInterface
    fun openLineManager() = onLines()

    @JavascriptInterface
    fun reloadPage() = onReload()

    @JavascriptInterface
    fun getActiveLabel(): String = onLabel()

    @JavascriptInterface
    fun syncTheme(isDark: Boolean) = onTheme(isDark)

    @JavascriptInterface
    fun downloadFile(url: String, fileName: String) = onDownload(url, fileName)

    @JavascriptInterface
    fun requestNotificationPermission() = onRequestNotificationPermission()

    @JavascriptInterface
    fun getNotificationPermission(): String = onGetNotificationPermission()

    @JavascriptInterface
    fun showNotification(payloadJson: String) = onShowNotification(payloadJson)
}

class MainActivity : AppCompatActivity() {

    private lateinit var store: ConnectionStore
    private lateinit var rootStack: FrameLayout
    private lateinit var contentContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var welcomeOverlay: LinearLayout
    private lateinit var offlineOverlay: LinearLayout
    private lateinit var offlineMsgView: TextView
    private lateinit var splashOverlay: FrameLayout
    private lateinit var splashTextureView: TextureView
    private lateinit var splashEndPosterView: ImageView
    private lateinit var splashCoverView: View
    private var splashMediaPlayer: MediaPlayer? = null
    private var splashSurface: Surface? = null
    private var splashVideoStarted: Boolean = false
    private var splashVideoFinished: Boolean = false
    private lateinit var topEscapeStrip: View

    private val mainHandler = Handler(Looper.getMainLooper())
    private var profiles: MutableList<ConnectionProfile> = mutableListOf()
    private var activeProfile: ConnectionProfile? = null
    private var triedAutoReauthProfileId: String = ""
    private val lineProbeExecutor = Executors.newFixedThreadPool(4)
    private var lineCheckEpoch = 0
    private var lineCheckTask: Runnable? = null
    private var lineMonitoring = false
    private var lineFailures = 0
    private var lineLatencyMs = -1L
    private var lineNavigationFailed = false
    private var lineRecoveryAttempted = false
    private var isDarkTheme: Boolean = false
    private var lastBackAt: Long = 0L
    private var lastTopSafeTapAt: Long = 0L

    private var splashMinDone: Boolean = false
    private var splashPageReady: Boolean = false
    private var splashDismissed: Boolean = false
    private var pendingThreadId: String = ""
    private var nextNotificationId: Int = 2000

    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        notifyWebNotificationPermission(if (granted) "granted" else "denied")
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val cb = pendingFileCallback ?: return@registerForActivityResult
        pendingFileCallback = null
        val data = result.data
        if (result.resultCode != RESULT_OK || data == null) {
            cb.onReceiveValue(null)
            return@registerForActivityResult
        }
        val uris = mutableListOf<Uri>()
        val clip = data.clipData
        if (clip != null) {
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { uris.add(it) }
            }
        } else {
            data.data?.let { uris.add(it) }
        }
        cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    private val qrScanLauncher = registerForActivityResult(ScanContract()) { result ->
        val raw = result.contents?.trim().orEmpty()
        if (raw.isEmpty()) return@registerForActivityResult
        handleIncomingEndpoint(raw)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = ConnectionStore(this)
        ensureNotificationChannels()
        WindowCompat.setDecorFitsSystemWindows(window, false)
        applySystemBars(dark = false, splashMode = true)

        buildUi()
        setContentView(rootStack)
        setupBackNavigation()

        profiles = store.loadProfiles()
        val incomingThread = intent?.getStringExtra(EXTRA_THREAD_ID)?.trim().orEmpty()
        if (incomingThread.isNotEmpty()) {
            pendingThreadId = incomingThread
        }
        val incomingUrl = extractPairUrl(intent)
        if (incomingUrl.isNotEmpty()) {
            handleIncomingEndpoint(incomingUrl)
        } else if (profiles.isNotEmpty()) {
            val savedId = store.getActiveProfileId()
            val chosen = profiles.firstOrNull { it.id == savedId } ?: profiles.first()
            connectToProfile(chosen, forcePairUrl = false)
        } else {
            showWelcomeState()
        }

        startLaunchSplash()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val incomingThread = intent.getStringExtra(EXTRA_THREAD_ID)?.trim().orEmpty()
        if (incomingThread.isNotEmpty()) {
            pendingThreadId = incomingThread
            deliverPendingThreadToWeb()
        }
        val incomingUrl = extractPairUrl(intent)
        if (incomingUrl.isNotEmpty()) {
            handleIncomingEndpoint(incomingUrl)
        }
    }

    override fun onStart() {
        super.onStart()
        lineMonitoring = true
        scheduleLineCheck(0)
    }

    override fun onStop() {
        lineMonitoring = false
        scheduleLineCheck(0)
        super.onStop()
    }

    override fun onPause() {
        super.onPause()
        runCatching { CookieManager.getInstance().flush() }
    }

    override fun onDestroy() {
        lineProbeExecutor.shutdownNow()
        mainHandler.removeCallbacksAndMessages(null)
        releaseSplashPlayer()
        webView.destroy()
        super.onDestroy()
    }

    private fun extractPairUrl(intent: Intent?): String {
        if (intent == null) return ""
        val extra = intent.getStringExtra("pairUrl")?.trim().orEmpty()
        if (extra.isNotEmpty()) return extra
        val data = intent.data
        if (data != null && data.scheme.equals("looma", ignoreCase = true)) {
            return data.getQueryParameter("url")?.trim().orEmpty()
        }
        return ""
    }

    private fun buildUi() {
        rootStack = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#FAF5F0"))
        }

        contentContainer = FrameLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#FAF9F5"))
        }

        ViewCompat.setOnApplyWindowInsetsListener(contentContainer) { view, insets ->
            val sys = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(sys.left, sys.top, sys.right, maxOf(sys.bottom, ime.bottom))
            if (::topEscapeStrip.isInitialized) {
                val lp = topEscapeStrip.layoutParams
                lp.height = maxOf(sys.top, dp(20))
                topEscapeStrip.layoutParams = lp
            }
            insets
        }

        webView = createConfiguredWebView()
        contentContainer.addView(
            webView,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        )

        offlineOverlay = createOfflineOverlay()
        contentContainer.addView(
            offlineOverlay,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        )

        welcomeOverlay = createWelcomeOverlay()
        contentContainer.addView(
            welcomeOverlay,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        )

        rootStack.addView(contentContainer)

        topEscapeStrip = View(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            setOnClickListener {
                val now = System.currentTimeMillis()
                if (now - lastTopSafeTapAt <= 480L) {
                    lastTopSafeTapAt = 0L
                    openLineManagerSheet()
                } else {
                    lastTopSafeTapAt = now
                }
            }
        }
        rootStack.addView(
            topEscapeStrip,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(24), Gravity.TOP)
        )

        splashOverlay = createSplashOverlay()
        rootStack.addView(
            splashOverlay,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        )
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createConfiguredWebView(): WebView {
        val wv = WebView(this)
        wv.setBackgroundColor(Color.parseColor("#FAF9F5"))
        val settings = wv.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        settings.loadWithOverviewMode = true
        settings.useWideViewPort = true
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.userAgentString = USER_AGENT

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(wv, true)

        val bridge = LoomaJsBridge(
            onScan = { mainHandler.post { launchQrScanner() } },
            onLines = { mainHandler.post { openLineManagerSheet() } },
            onReload = { mainHandler.post { reloadCurrentPage() } },
            onLabel = {
                activeProfile?.let { lineKind(it) + if (lineLatencyMs >= 0) " · $lineLatencyMs ms" else "" }.orEmpty()
            },
            onTheme = { dark ->
                mainHandler.post {
                    isDarkTheme = dark
                    if (splashDismissed) {
                        applySystemBars(dark, splashMode = false)
                    }
                }
            },
            onDownload = { url, fileName -> mainHandler.post { startNativeDownload(url, fileName) } },
            onRequestNotificationPermission = { mainHandler.post { requestNativeNotificationPermission() } },
            onGetNotificationPermission = { getNativeNotificationPermission() },
            onShowNotification = { payloadJson -> mainHandler.post { showNativeNotification(payloadJson) } }
        )
        // Expose both HarmonyBridge (shared with /m mobile.js) and LoomaBridge
        wv.addJavascriptInterface(bridge, "HarmonyBridge")
        wv.addJavascriptInterface(bridge, "LoomaBridge")

        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val target = request?.url ?: return false
                val scheme = target.scheme?.lowercase() ?: ""
                if (scheme == "http" || scheme == "https") {
                    val activeHost = activeProfile?.let { Uri.parse(it.origin).host }
                    if (activeHost != null && target.host.equals(activeHost, ignoreCase = true)) {
                        return false
                    }
                    // Open external docs/links in system browser
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, target)) }
                    return true
                }
                return false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                runCatching { CookieManager.getInstance().flush() }
                if (!url.isNullOrEmpty() && url != "about:blank") {
                    splashPageReady = true
                    tryDismissSplash()
                    deliverPendingThreadToWeb()
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    val code = error?.errorCode ?: -1
                    lineNavigationFailed = true
                    offlineMsgView.text = "暂时无法连接电脑 ($code)"
                    offlineOverlay.visibility = View.VISIBLE
                    splashPageReady = true
                    tryDismissSplash()
                }
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: WebResourceResponse?
            ) {
                super.onReceivedHttpError(view, request, errorResponse)
                if (request?.isForMainFrame == true) {
                    val status = errorResponse?.statusCode ?: 0
                    val reqUrl = request.url?.toString().orEmpty()
                    if (status == 401 || status == 403) {
                        val profile = activeProfile
                        if (
                            profile != null
                            && profile.connectUrl.contains("/connect/")
                            && !reqUrl.contains("/connect/")
                            && triedAutoReauthProfileId != profile.id
                        ) {
                            triedAutoReauthProfileId = profile.id
                            loadIntoWeb(profile.connectUrl)
                            return
                        }
                        offlineMsgView.text = formatHttpErrorMessage(status)
                        offlineOverlay.visibility = View.VISIBLE
                        splashPageReady = true
                        tryDismissSplash()
                        return
                    }
                    if (status >= 500) {
                        lineNavigationFailed = true
                        offlineMsgView.text = formatHttpErrorMessage(status)
                        offlineOverlay.visibility = View.VISIBLE
                        splashPageReady = true
                        tryDismissSplash()
                    }
                }
            }
        }

        wv.webChromeClient = object : WebChromeClient() {
            override fun onReceivedTitle(view: WebView?, title: String?) {
                super.onReceivedTitle(view, title)
                val clean = title?.trim().orEmpty()
                if (isDeadTunnelTitle(clean)) {
                    lineNavigationFailed = true
                    offlineMsgView.text = "公网隧道或服务端已断开 ($clean)\n请切换备用线路或重新扫码"
                    offlineOverlay.visibility = View.VISIBLE
                    splashPageReady = true
                    tryDismissSplash()
                }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                pendingFileCallback?.onReceiveValue(null)
                pendingFileCallback = filePathCallback
                val acceptTypes = fileChooserParams?.acceptTypes
                    ?.map { it.trim() }
                    ?.filter { it.isNotEmpty() }
                    ?: emptyList()
                val isImageOnly = acceptTypes.isNotEmpty() && acceptTypes.all { it.startsWith("image/") }
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = if (isImageOnly) "image/*" else "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, !isImageOnly)
                }
                return try {
                    fileChooserLauncher.launch(Intent.createChooser(intent, if (isImageOnly) "选择图片" else "选择附件"))
                    true
                } catch (_: Exception) {
                    pendingFileCallback = null
                    false
                }
            }
        }

        wv.setDownloadListener { url, _, contentDisposition, mimeType, _ ->
            val guessed = URLUtil.guessFileName(url, contentDisposition, mimeType)
            startNativeDownload(url, guessed)
        }

        return wv
    }

    private fun createWelcomeOverlay(): LinearLayout {
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#FAF7F2"))
            setPadding(dp(28), dp(36), dp(28), dp(36))
            visibility = View.GONE

            val icon = ImageView(context).apply {
                setImageResource(R.mipmap.ic_launcher)
                layoutParams = LinearLayout.LayoutParams(dp(88), dp(88)).apply {
                    bottomMargin = dp(20)
                }
            }
            addView(icon)

            addView(TextView(context).apply {
                text = "Cantor"
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 30f)
                setTextColor(Color.parseColor("#1F1E1C"))
                typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
                letterSpacing = 0.08f
                gravity = Gravity.CENTER
            })

            addView(TextView(context).apply {
                text = "Codex · Antigravity · DeepSeek 远程任务伴侣"
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                setTextColor(Color.parseColor("#7C766C"))
                gravity = Gravity.CENTER
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply {
                    topMargin = dp(8)
                    bottomMargin = dp(36)
                }
            })

            addView(pillButton("扫码配对电脑", primary = true) { launchQrScanner() }.apply {
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(50)).apply {
                    bottomMargin = dp(12)
                }
            })

            addView(pillButton("手动粘贴配对链接", primary = false) { openLineManagerSheet() }.apply {
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(48))
            })

            addView(TextView(context).apply {
                text = "在电脑运行 start-remote.bat / start-remote.ps1\n扫描终端输出的局域网或公网隧道二维码即可直连"
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                setTextColor(Color.parseColor("#9A9389"))
                gravity = Gravity.CENTER
                setLineSpacing(dp(4).toFloat(), 1f)
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = dp(26) }
            })
        }
    }

    private fun createOfflineOverlay(): LinearLayout {
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#F5FAF7F2"))
            setPadding(dp(28), dp(28), dp(28), dp(28))
            visibility = View.GONE

            addView(TextView(context).apply {
                text = "连接已断开"
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
                setTextColor(Color.parseColor("#1F1E1C"))
                typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            })

            offlineMsgView = TextView(context).apply {
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setTextColor(Color.parseColor("#7C766C"))
                gravity = Gravity.CENTER
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply {
                    topMargin = dp(8)
                    bottomMargin = dp(24)
                }
            }
            addView(offlineMsgView)

            addView(pillButton("重新连接", primary = true) { reloadCurrentPage() }.apply {
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(46)).apply {
                    bottomMargin = dp(10)
                }
            })

            addView(pillButton("直接扫码配对", primary = false) { launchQrScanner() }.apply {
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(46)).apply {
                    bottomMargin = dp(10)
                }
            })

            addView(pillButton("切换 / 管理线路", primary = false) { openLineManagerSheet() }.apply {
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(46))
            })

            addView(TextView(context).apply {
                text = "任何页面下双击顶部状态栏也可随时呼出线路管理"
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                setTextColor(Color.parseColor("#9A9389"))
                gravity = Gravity.CENTER
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = dp(14) }
            })
        }
    }

    private fun formatHttpErrorMessage(status: Int): String {
        return when (status) {
            401, 403 -> "连接鉴权已失效或缺少配对令牌 (HTTP $status)\n请重新扫码配对或切换线路"
            530 -> "公网隧道已离线 (Cloudflare 1033 / HTTP 530)\n请切换备用线路或重新扫码"
            502, 503, 504 -> "电脑端服务暂时不可达 (HTTP $status)\n请稍后重试或切换线路"
            else -> "服务端响应异常 (HTTP $status)\n请重试连接或重新扫码"
        }
    }

    private fun isDeadTunnelTitle(rawTitle: String): Boolean {
        val t = rawTitle.trim().lowercase()
        if (t.isEmpty()) return false
        return t.contains("error 1033")
            || t.contains("cloudflare tunnel error")
            || t.contains("502 bad gateway")
            || t.contains("503 service")
            || t.contains("504 gateway")
            || t.contains("tunnel not found")
    }

    private fun createSplashOverlay(): FrameLayout {
        val splashBgColor = Color.parseColor("#FAF5F0")
        return FrameLayout(this).apply {
            setBackgroundColor(splashBgColor)
            isClickable = true
            isFocusable = true

            splashTextureView = TextureView(context).apply {
                isOpaque = true
                layoutParams = FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    Gravity.CENTER
                )
            }
            addView(splashTextureView)

            addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
                val cw = v.width
                val ch = v.height
                if (cw > 0 && ch > 0) {
                    val targetRatio = 9f / 16f
                    val containerRatio = cw.toFloat() / ch.toFloat()
                    val vw: Int
                    val vh: Int
                    if (containerRatio > targetRatio) {
                        vh = ch
                        vw = (ch * targetRatio).roundToInt()
                    } else {
                        vw = cw
                        vh = (cw / targetRatio).roundToInt()
                    }
                    val lp = splashTextureView.layoutParams as FrameLayout.LayoutParams
                    if (lp.width != vw || lp.height != vh) {
                        lp.width = vw
                        lp.height = vh
                        lp.gravity = Gravity.CENTER
                        splashTextureView.layoutParams = lp
                    }
                }
            }

            splashEndPosterView = ImageView(context).apply {
                setImageResource(R.drawable.cantor_splash_end)
                scaleType = ImageView.ScaleType.FIT_CENTER
                alpha = 0f
                layoutParams = FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                )
            }
            addView(splashEndPosterView)

            splashCoverView = View(context).apply {
                setBackgroundColor(splashBgColor)
                alpha = 1f
                layoutParams = FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                )
            }
            addView(splashCoverView)
        }
    }

    private fun releaseSplashPlayer() {
        runCatching {
            splashMediaPlayer?.let { mp ->
                if (mp.isPlaying) mp.stop()
                mp.release()
            }
        }
        splashMediaPlayer = null
        runCatching { splashSurface?.release() }
        splashSurface = null
    }

    private fun playSplashVideoOnSurface(surfaceTexture: SurfaceTexture) {
        if (splashDismissed || splashVideoFinished) return
        releaseSplashPlayer()
        val surface = Surface(surfaceTexture)
        splashSurface = surface
        try {
            val afd = resources.openRawResourceFd(R.raw.cantor_splash_v4)
            val mp = MediaPlayer()
            splashMediaPlayer = mp
            mp.setDataSource(afd.fileDescriptor, afd.startOffset, afd.length)
            afd.close()
            mp.setSurface(surface)
            mp.isLooping = false
            mp.setVolume(0f, 0f)
            mp.setOnInfoListener { _, what, _ ->
                if (what == MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START) {
                    splashVideoStarted = true
                    splashCoverView.visibility = View.GONE
                    true
                } else {
                    false
                }
            }
            mp.setOnPreparedListener { player ->
                if (splashDismissed || splashVideoFinished) {
                    releaseSplashPlayer()
                    return@setOnPreparedListener
                }
                player.start()
                mainHandler.postDelayed({
                    if (!splashDismissed && !splashVideoStarted) {
                        splashVideoStarted = true
                        splashCoverView.visibility = View.GONE
                    }
                }, 70L)
            }
            mp.setOnCompletionListener {
                onSplashVideoCompleted()
            }
            mp.setOnErrorListener { _, _, _ ->
                onSplashVideoFailed()
                true
            }
            mp.prepareAsync()
        } catch (_: Throwable) {
            onSplashVideoFailed()
        }
    }

    private fun onSplashVideoCompleted() {
        if (splashVideoFinished) return
        splashVideoFinished = true
        splashCoverView.visibility = View.GONE
        splashEndPosterView.alpha = 1f
        splashTextureView.visibility = View.GONE
        releaseSplashPlayer()
        splashMinDone = true
        if (activeProfile == null) splashPageReady = true
        tryDismissSplash()
    }

    private fun onSplashVideoFailed() {
        if (splashVideoFinished || splashDismissed) return
        splashVideoFinished = true
        releaseSplashPlayer()
        splashTextureView.visibility = View.GONE
        splashCoverView.visibility = View.GONE
        splashEndPosterView.animate()
            .alpha(1f)
            .setDuration(320L)
            .setInterpolator(DecelerateInterpolator())
            .start()
        mainHandler.postDelayed({
            splashMinDone = true
            if (activeProfile == null) splashPageReady = true
            tryDismissSplash()
        }, 1250L)
    }

    private fun startLaunchSplash() {
        splashVideoStarted = false
        splashVideoFinished = false

        splashTextureView.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(st: SurfaceTexture, width: Int, height: Int) {
                playSplashVideoOnSurface(st)
            }
            override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) {}
            override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
                releaseSplashPlayer()
                return true
            }
            override fun onSurfaceTextureUpdated(st: SurfaceTexture) {}
        }
        if (splashTextureView.isAvailable) {
            splashTextureView.surfaceTexture?.let { playSplashVideoOnSurface(it) }
        }

        mainHandler.postDelayed({
            if (!splashVideoStarted && !splashVideoFinished && !splashDismissed) {
                onSplashVideoFailed()
            }
        }, 1200L)

        mainHandler.postDelayed({
            splashMinDone = true
            splashPageReady = true
            tryDismissSplash()
        }, 4800L)
    }

    private fun tryDismissSplash() {
        if (splashDismissed || !splashMinDone || !splashPageReady) return
        splashDismissed = true
        splashCoverView.visibility = View.GONE
        splashEndPosterView.alpha = 1f
        splashTextureView.visibility = View.GONE
        releaseSplashPlayer()
        applySystemBars(isDarkTheme, splashMode = false)
        splashOverlay.animate()
            .alpha(0f).scaleX(1.035f).scaleY(1.035f)
            .setDuration(420L)
            .setInterpolator(PathInterpolator(0.4f, 0f, 0.2f, 1f))
            .withEndAction {
                splashOverlay.visibility = View.GONE
            }
            .start()
    }

    private fun applySystemBars(dark: Boolean, splashMode: Boolean) {
        isDarkTheme = dark
        val bgHex = when {
            splashMode -> "#FAF5F0"
            dark -> "#141413"
            else -> "#FAF9F5"
        }
        val color = Color.parseColor(bgHex)
        @Suppress("DEPRECATION")
        window.statusBarColor = color
        @Suppress("DEPRECATION")
        window.navigationBarColor = color
        if (::contentContainer.isInitialized) {
            contentContainer.setBackgroundColor(color)
            rootStack.setBackgroundColor(color)
        }
        val ctrl = WindowInsetsControllerCompat(window, window.decorView)
        val lightIcons = !splashMode && dark
        ctrl.isAppearanceLightStatusBars = !lightIcons
        ctrl.isAppearanceLightNavigationBars = !lightIcons
    }

    private fun showWelcomeState() {
        activeProfile = null
        scheduleLineCheck(0)
        offlineOverlay.visibility = View.GONE
        welcomeOverlay.visibility = View.VISIBLE
        splashPageReady = true
        tryDismissSplash()
    }

    private fun handleIncomingEndpoint(raw: String) {
        val profile = store.upsertFromUrl(raw)
        if (profile == null) {
            Toast.makeText(this, "未识别到有效的 http/https 配对链接", Toast.LENGTH_SHORT).show()
            return
        }
        profiles = store.loadProfiles()
        store.rememberLineId(profile.id, "")
        connectToProfile(profile, forcePairUrl = true)
        Toast.makeText(this, "已连接：${profile.label}", Toast.LENGTH_SHORT).show()
    }

    private fun connectToProfile(profile: ConnectionProfile, forcePairUrl: Boolean) {
        activeProfile = profile
        lineLatencyMs = -1
        lineNavigationFailed = false
        lineRecoveryAttempted = false
        lineFailures = 0
        scheduleLineCheck(0)
        triedAutoReauthProfileId = ""
        store.setActiveProfileId(profile.id)
        welcomeOverlay.visibility = View.GONE
        offlineOverlay.visibility = View.GONE
        val target = if (forcePairUrl || profile.connectUrl.contains("/connect/")) {
            profile.connectUrl
        } else {
            "${profile.origin}/m"
        }
        loadIntoWeb(target)
    }

    private fun scheduleLineCheck(delay: Long) {
        lineCheckTask?.let { mainHandler.removeCallbacks(it) }
        val epoch = ++lineCheckEpoch
        val profile = activeProfile ?: return
        if (!lineMonitoring) return
        lineCheckTask = Runnable { checkActiveLine(profile, epoch) }.also {
            mainHandler.postDelayed(it, delay)
        }
    }

    private fun checkActiveLine(profile: ConnectionProfile, epoch: Int) {
        val knownLineId = store.getLineId(profile.id)
        lineProbeExecutor.execute {
            val current = probeLine(profile)
            mainHandler.post {
                if (epoch == lineCheckEpoch) applyLineCheck(profile, knownLineId, current, epoch)
            }
        }
    }

    private fun applyLineCheck(profile: ConnectionProfile, knownLineId: String, current: LineHealth?, epoch: Int) {
        if (current != null && (knownLineId.isEmpty() || current.lineId == knownLineId || current.lineId.isEmpty())) {
            lineFailures = 0
            lineLatencyMs = current.latencyMs
            if (current.lineId.isNotEmpty()) store.rememberLineId(profile.id, current.lineId)
            if (lineNavigationFailed && !lineRecoveryAttempted) {
                reloadCurrentPage()
                lineRecoveryAttempted = true
            } else {
                scheduleLineCheck(15_000)
            }
            return
        }
        lineLatencyMs = -1
        lineFailures++
        lineRecoveryAttempted = false
        if (lineFailures < 2 || knownLineId.isEmpty()) {
            scheduleLineCheck(if (lineFailures == 1) 4_000 else 15_000)
            return
        }

        val candidates = profiles.filter { it.id != profile.id }
        val checks = candidates.map { candidate ->
            CompletableFuture.supplyAsync({ candidate to probeLine(candidate) }, lineProbeExecutor)
        }
        CompletableFuture.allOf(*checks.toTypedArray()).thenRun {
            val best = checks.mapNotNull { check ->
                val (candidate, health) = check.join()
                health?.takeIf { it.lineId == knownLineId && (!it.authRequired || candidate.connectUrl.contains("/connect/")) }
                    ?.let { candidate to it }
            }.minWithOrNull(compareBy({ linePriority(it.first) }, { it.second.latencyMs }))
            mainHandler.post {
                if (epoch != lineCheckEpoch) return@post
                if (best == null) {
                    scheduleLineCheck(15_000)
                } else {
                    val (alternate, health) = best
                    store.rememberLineId(alternate.id, knownLineId)
                    connectToProfile(alternate, forcePairUrl = false)
                    lineLatencyMs = health.latencyMs
                    Toast.makeText(this, "已切换至" + lineKind(alternate) + " · " + lineLatencyMs + " ms", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun loadIntoWeb(url: String) {
        val headers = mapOf(
            "X-Pinggy-No-Screen" to "1",
            "X-Pinggy-No-Screen-Cookie" to "true"
        )
        webView.loadUrl(url, headers)
    }

    private fun reloadCurrentPage() {
        val profile = activeProfile ?: return
        offlineOverlay.visibility = View.GONE
        connectToProfile(profile, forcePairUrl = false)
    }

    private fun launchQrScanner() {
        val opts = ScanOptions().apply {
            setCaptureActivity(PortraitScanActivity::class.java)
            setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            setPrompt("将电脑端 Cantor 配对二维码放入框内")
            setBeepEnabled(false)
            setOrientationLocked(true)
            setBarcodeImageEnabled(false)
        }
        qrScanLauncher.launch(opts)
    }

    private fun openLineManagerSheet() {
        val dialog = BottomSheetDialog(this)
        val dark = isDarkTheme
        val sheetBg = Color.parseColor(if (dark) "#1C1B19" else "#FAF8F4")
        val cardBg = Color.parseColor(if (dark) "#262421" else "#FFFFFF")
        val textMain = Color.parseColor(if (dark) "#ECEAE4" else "#1F1E1C")
        val textMuted = Color.parseColor(if (dark) "#9A948A" else "#7C766C")
        val borderCol = Color.parseColor(if (dark) "#33302B" else "#E6DFD3")

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply {
                setColor(sheetBg)
                cornerRadii = floatArrayOf(dp(24f), dp(24f), dp(24f), dp(24f), 0f, 0f, 0f, 0f)
            }
            setPadding(dp(20), dp(14), dp(20), dp(26))
        }

        container.addView(View(this).apply {
            background = GradientDrawable().apply {
                setColor(borderCol)
                cornerRadius = dp(2f)
            }
            layoutParams = LinearLayout.LayoutParams(dp(38), dp(4)).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                bottomMargin = dp(16)
            }
        })

        container.addView(TextView(this).apply {
            text = "连接线路管理"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            setTextColor(textMain)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(14) }
        })

        container.addView(pillButton("扫码添加 / 更新线路", primary = true) {
            dialog.dismiss()
            launchQrScanner()
        }.apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(46)).apply {
                bottomMargin = dp(12)
            }
        })

        // Manual URL paste row
        val inputRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(16) }
        }
        val urlInput = EditText(this).apply {
            hint = "粘贴 http://192.168... 或 https://..."
            setHintTextColor(textMuted)
            setTextColor(textMain)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            isSingleLine = true
            background = GradientDrawable().apply {
                setColor(cardBg)
                setStroke(dp(1), borderCol)
                cornerRadius = dp(12f)
            }
            setPadding(dp(12), dp(10), dp(12), dp(10))
            layoutParams = LinearLayout.LayoutParams(0, dp(44), 1f).apply { marginEnd = dp(8) }
        }
        val addBtn = pillButton("连接", primary = false) {
            val raw = urlInput.text?.toString()?.trim().orEmpty()
            if (raw.isNotEmpty()) {
                dialog.dismiss()
                handleIncomingEndpoint(raw)
            }
        }.apply {
            layoutParams = LinearLayout.LayoutParams(dp(72), dp(44))
        }
        inputRow.addView(urlInput)
        inputRow.addView(addBtn)
        container.addView(inputRow)

        val listBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        profiles = store.loadProfiles()
        if (profiles.isEmpty()) {
            listBox.addView(TextView(this).apply {
                text = "暂无已保存线路"
                setTextColor(textMuted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                gravity = Gravity.CENTER
                setPadding(0, dp(16), 0, dp(12))
            })
        } else {
            for (p in profiles) {
                val isCurrent = activeProfile?.id == p.id
                val row = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    background = GradientDrawable().apply {
                        setColor(cardBg)
                        setStroke(dp(if (isCurrent) 2 else 1), if (isCurrent) Color.parseColor("#D97757") else borderCol)
                        cornerRadius = dp(14f)
                    }
                    setPadding(dp(14), dp(12), dp(10), dp(12))
                    layoutParams = LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                    ).apply { bottomMargin = dp(8) }
                    setOnClickListener {
                        dialog.dismiss()
                        connectToProfile(p, forcePairUrl = false)
                    }
                }
                val info = LinearLayout(this).apply {
                    orientation = LinearLayout.VERTICAL
                    layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                }
                val kindTag = lineKind(p)
                info.addView(TextView(this).apply {
                    text = if (isCurrent) "● ${p.label}" else p.label
                    setTextColor(if (isCurrent) Color.parseColor("#D97757") else textMain)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                    typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
                    isSingleLine = true
                })
                info.addView(TextView(this).apply {
                    text = "$kindTag · " + (if (isCurrent && lineLatencyMs >= 0) "$lineLatencyMs ms · " else "") + p.origin
                    setTextColor(textMuted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                    isSingleLine = true
                })
                val del = TextView(this).apply {
                    text = "删除"
                    setTextColor(textMuted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                    setPadding(dp(10), dp(6), dp(8), dp(6))
                    setOnClickListener {
                        profiles = store.deleteProfile(p.id)
                        dialog.dismiss()
                        if (profiles.isEmpty()) showWelcomeState() else openLineManagerSheet()
                    }
                }
                row.addView(info)
                row.addView(del)
                listBox.addView(row)
            }
        }

        val scroll = ScrollView(this).apply {
            addView(listBox)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            )
        }
        container.addView(scroll)
        dialog.setContentView(container)
        dialog.show()
    }

    private fun ensureNotificationChannels() {
        val nm = getSystemService(NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val urgentChannel = NotificationChannel(
            CHANNEL_URGENT,
            "权限审批与模型异常",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "权限待审批、人工确认以及模型报错或额度异常提醒"
            enableVibration(true)
        }
        val doneChannel = NotificationChannel(
            CHANNEL_COMPLETED,
            "任务完成提醒",
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
            description = "AI 任务执行完成或交付成品时的提醒"
            enableVibration(true)
        }
        nm.createNotificationChannel(urgentChannel)
        nm.createNotificationChannel(doneChannel)
    }

    private fun getNativeNotificationPermission(): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            return if (granted) "granted" else "prompt"
        }
        return if (NotificationManagerCompat.from(this).areNotificationsEnabled()) "granted" else "denied"
    }

    private fun requestNativeNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (granted) {
                notifyWebNotificationPermission("granted")
            } else {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        } else {
            notifyWebNotificationPermission(getNativeNotificationPermission())
        }
    }

    private fun notifyWebNotificationPermission(status: String) {
        if (!::webView.isInitialized) return
        val escaped = JSONObject.quote(status)
        webView.evaluateJavascript(
            "window.LoomaNotificationPermissionChanged && window.LoomaNotificationPermissionChanged($escaped);",
            null
        )
    }

    private fun deliverPendingThreadToWeb() {
        val tid = pendingThreadId.trim()
        if (tid.isEmpty() || !::webView.isInitialized) return
        val current = webView.url.orEmpty()
        if (current.isEmpty() || current == "about:blank") return
        pendingThreadId = ""
        val escaped = JSONObject.quote(tid)
        webView.evaluateJavascript(
            "window.LoomaOpenThread && window.LoomaOpenThread($escaped);",
            null
        )
    }

    @SuppressLint("MissingPermission")
    private fun showNativeNotification(payloadJson: String) {
        if (getNativeNotificationPermission() != "granted") return
        val obj = runCatching { JSONObject(payloadJson) }.getOrNull() ?: return
        val title = obj.optString("title", "Cantor 通知").trim().ifEmpty { "Cantor 通知" }
        val body = obj.optString("body", "").trim().ifEmpty { "请打开 Cantor 查看任务状态" }
        val kind = obj.optString("kind", "task_completed")
        val severity = obj.optString("severity", "normal")
        val threadId = obj.optString("threadId", "").trim()
        val isUrgent = severity == "urgent" || kind == "approval_required" || kind == "model_issue"
        val channelId = if (isUrgent) CHANNEL_URGENT else CHANNEL_COMPLETED
        val notifId = ++nextNotificationId

        val tapIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (threadId.isNotEmpty()) putExtra(EXTRA_THREAD_ID, threadId)
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pendingIntent = PendingIntent.getActivity(this, notifId, tapIntent, piFlags)

        val builder = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .setPriority(if (isUrgent) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)

        runCatching {
            NotificationManagerCompat.from(this).notify(notifId, builder.build())
        }
    }

    private fun startNativeDownload(rawUrl: String, suggestedName: String) {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return
        val fullUrl = if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
            trimmed
        } else {
            val base = activeProfile?.origin ?: return
            if (trimmed.startsWith("/")) "$base$trimmed" else "$base/$trimmed"
        }
        val cleanName = suggestedName.trim()
            .replace(Regex("[<>:\"/\\\\|?*]"), "_")
            .ifEmpty { "cantor_${System.currentTimeMillis()}" }
            .takeLast(72)

        try {
            val dm = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
            val req = DownloadManager.Request(Uri.parse(fullUrl)).apply {
                setTitle(cleanName)
                setDescription("Cantor 正在保存到下载目录")
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                addRequestHeader("User-Agent", USER_AGENT)
                addRequestHeader("X-Pinggy-No-Screen", "1")
                val cookie = CookieManager.getInstance().getCookie(fullUrl)
                if (!cookie.isNullOrEmpty()) addRequestHeader("Cookie", cookie)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "Cantor${File.separator}$cleanName")
            }
            dm.enqueue(req)
            Toast.makeText(this, "开始下载：$cleanName（保存至 Downloads/Cantor）", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            Toast.makeText(this, "下载失败：${e.message}", Toast.LENGTH_SHORT).show()
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (activeProfile != null && webView.canGoBack()) {
                    webView.goBack()
                    return
                }
                val now = System.currentTimeMillis()
                if (now - lastBackAt < 2000L) {
                    finish()
                } else {
                    lastBackAt = now
                    Toast.makeText(this@MainActivity, "再按一次返回键退出", Toast.LENGTH_SHORT).show()
                }
            }
        })
    }

    private fun pillButton(label: String, primary: Boolean, onClick: () -> Unit): Button {
        return Button(this).apply {
            text = label
            isAllCaps = false
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(Color.parseColor(if (primary) "#FFFFFF" else "#1F1E1C"))
            background = GradientDrawable().apply {
                setColor(Color.parseColor(if (primary) "#D97757" else "#FFFFFF"))
                if (!primary) setStroke(dp(1), Color.parseColor("#DFD8CB"))
                cornerRadius = dp(14f)
            }
            stateListAnimator = null
            setOnClickListener { onClick() }
        }
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).roundToInt()
    private fun dp(v: Float): Float = v * resources.displayMetrics.density

    companion object {
        private const val USER_AGENT = "Looma/1.0 (AgentRemote; Android; Mobile)"
        private const val EXTRA_THREAD_ID = "openThreadId"
        private const val CHANNEL_URGENT = "looma_alerts_urgent"
        private const val CHANNEL_COMPLETED = "looma_alerts_completed"
    }
}
