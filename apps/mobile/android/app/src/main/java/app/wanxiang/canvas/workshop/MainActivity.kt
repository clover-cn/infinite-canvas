package app.wanxiang.canvas.workshop

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Insets
import android.graphics.Point
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.net.Uri
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.window.OnBackInvokedDispatcher
import android.widget.FrameLayout
import android.widget.Toast
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.webkit.ServiceWorkerClientCompat
import androidx.webkit.ServiceWorkerControllerCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.webkit.WebMessageCompat
import androidx.webkit.JavaScriptReplyProxy
import com.google.zxing.integration.android.IntentIntegrator
import java.io.IOException
import org.json.JSONObject

class MainActivity : Activity() {
    private lateinit var capture: NativeCapture
    private var lanScanReply: JavaScriptReplyProxy? = null
    private lateinit var surface: FrameLayout
    private lateinit var workbench: WebView
    private val splashHandler = Handler(Looper.getMainLooper())
    private var keepSplashOnScreen = false
    private var splashShownAt = 0L
    private var splashReleaseRunnable: Runnable? = null
    private val splashTimeoutRunnable = Runnable { keepSplashOnScreen = false }
    private lateinit var downloads: NativeDownloads
    private lateinit var media: NativeMedia
    private lateinit var formFactor: String
    private lateinit var nativeHttp: NativeHttp
    private lateinit var nativeUpdate: NativeUpdate
    private lateinit var videoEditor: NativeVideoEditor
    private var fileSelection: ValueCallback<Array<Uri>>? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        val splashScreen = installSplashScreen()
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) {
            // 冷启动时保持系统启动窗直到工作台首帧就绪，只展示这一个启动页。
            keepSplashOnScreen = true
            splashShownAt = SystemClock.uptimeMillis()
            splashScreen.setKeepOnScreenCondition { keepSplashOnScreen }
            splashScreen.setOnExitAnimationListener { provider ->
                provider.view.animate()
                    .alpha(0f)
                    .setDuration(SPLASH_FADE_DURATION_MS)
                    .setInterpolator(DecelerateInterpolator())
                    .withEndAction { provider.remove() }
                    .start()
            }
            splashHandler.postDelayed(splashTimeoutRunnable, SPLASH_MAX_TIMEOUT_MS)
        }
        formFactor = savedInstanceState?.getString("formFactor") ?: detectFormFactor()
        workbench = WebView(this)
        media = NativeMedia.get(applicationContext)
        capture = NativeCapture(this, media)
        if (savedInstanceState == null) capture.receive(intent)
        nativeHttp = NativeHttp(media)
        nativeUpdate = NativeUpdate(this)
        videoEditor = NativeVideoEditor(this, media)
        @Suppress("DEPRECATION")
        val installed = packageManager.getPackageInfo(packageName, 0)
        val deviceInfo = JSONObject().put("formFactor", formFactor).put("platform", "android")
            .put("versionCode", installed.longVersionCode).put("versionName", installed.versionName)
            .put("manufacturer", Build.MANUFACTURER)
            .put("brand", Build.BRAND)
            .put("model", Build.MODEL)
            .put("osName", "Android")
            .put("osVersion", Build.VERSION.RELEASE)
            .put("apiLevel", Build.VERSION.SDK_INT)
            .put("abis", Build.SUPPORTED_ABIS.joinToString(","))
            .toString()
        downloads = NativeDownloads(this, WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER), media)
        val assets = WebViewAssetLoader.Builder()
            .setDomain(PREVIEW_HOST)
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        if (WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_BASIC_USAGE) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_SHOULD_INTERCEPT_REQUEST)) {
            val appAssets = applicationContext.assets
            // 注册脚本的请求可能绕过 WebViewClient，直接从安装包返回脚本。
            ServiceWorkerControllerCompat.getInstance().setServiceWorkerClient(object : ServiceWorkerClientCompat() {
                override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? {
                    if (request.method != "GET" || request.url.toString() != "https://$PREVIEW_HOST/plugin-files-sw.js") return null
                    return try {
                        WebResourceResponse("text/javascript", "utf-8", 200, "OK",
                            mapOf("Cache-Control" to "no-store"), appAssets.open("plugin-files-sw.js"))
                    } catch (_: IOException) {
                        WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), null)
                    }
                }
            })
        }
        workbench.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            // 禁止 WebView 页面级双指缩放，画布与图片对比的自定义双指手势仍正常生效。
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
        }
        workbench.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileSelection?.onReceiveValue(null)
                fileSelection = callback
                try {
                    startActivityForResult(params.createIntent(), PICK_WEB_FILES)
                } catch (_: ActivityNotFoundException) {
                    fileSelection = null
                    callback.onReceiveValue(null)
                }
                return true
            }
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(workbench, "CanvasGeneration", setOf("https://$PREVIEW_HOST")) { _, message, _, main, _ ->
                if (!main || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
                val counts = runCatching { JSONObject(message.data ?: return@addWebMessageListener) }.getOrNull() ?: return@addWebMessageListener
                GenerationService.update(this, counts.optInt("image"), counts.optInt("video"))
            }
            WebViewCompat.addWebMessageListener(workbench, "CanvasNativeAppearance", setOf("https://$PREVIEW_HOST")) { _, message, _, isMainFrame, _ ->
                if (!isMainFrame || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
                val value = message.data
                if (value != null && SYSTEM_BAR_APPEARANCE.matches(value)) {
                    updateSystemBars(Color.parseColor(value.substringAfter(':')), value.startsWith("dark:"))
                }
            }
            WebViewCompat.addWebMessageListener(workbench, "CanvasNativeSplash", setOf("https://$PREVIEW_HOST")) { _, message, _, isMainFrame, _ ->
                if (isMainFrame && message.type == WebMessageCompat.TYPE_STRING) {
                    markSplashReady()
                }
            }
            WebViewCompat.addWebMessageListener(workbench, "CanvasNativeDocs", setOf("https://$PREVIEW_HOST")) { _, message, _, isMainFrame, _ ->
                if (!isMainFrame || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
                val uri = Uri.parse(message.data ?: return@addWebMessageListener)
                if (uri.scheme !in setOf("https", "http") || uri.host.isNullOrBlank()) return@addWebMessageListener
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)) }
                    .onFailure { Toast.makeText(this, "无法打开文档，请检查系统浏览器。", Toast.LENGTH_SHORT).show() }
            }
            WebViewCompat.addWebMessageListener(workbench, "CanvasNativeDownload", setOf("https://$PREVIEW_HOST")) { _, message, _, isMainFrame, reply ->
                if (isMainFrame) downloads.receive(message, reply)
            }
            WebViewCompat.addWebMessageListener(workbench, "CanvasNativeHttp", setOf("https://$PREVIEW_HOST")) { _, message, _, isMainFrame, reply ->
                val payload = message.data
                if (isMainFrame && payload != null) {
                    val result = nativeHttp.control(payload)
                    if (result.isNotEmpty()) reply.postMessage(result)
                }
            }
            WebViewCompat.addWebMessageListener(workbench, "CanvasNativeUpdate", setOf("https://$PREVIEW_HOST")) { _, message, _, isMainFrame, reply ->
                if (isMainFrame && message.type == WebMessageCompat.TYPE_STRING) message.data?.let { nativeUpdate.start(it, reply::postMessage) }
            }
            WebViewCompat.addWebMessageListener(workbench, "CanvasCapture", setOf("https://$PREVIEW_HOST")) { _, message, _, main, reply ->
                if (main && message.type == WebMessageCompat.TYPE_STRING) message.data?.let { capture.command(it, reply) }
            }
            WebViewCompat.addWebMessageListener(workbench, "CanvasLanScan", setOf("https://$PREVIEW_HOST")) { _, message, _, isMainFrame, reply ->
                if (isMainFrame && message.type == WebMessageCompat.TYPE_STRING && message.data == "scan" && lanScanReply == null) {
                    lanScanReply = reply
                    try { IntentIntegrator(this).setDesiredBarcodeFormats(IntentIntegrator.QR_CODE).initiateScan() }
                    catch (_: Exception) { lanScanReply = null; reply.postMessage("") }
                }
            }
            WebViewCompat.addWebMessageListener(workbench, "CanvasNativeVideoEditor", setOf("https://$PREVIEW_HOST")) { _, message, _, isMainFrame, reply ->
                if (isMainFrame && message.type == WebMessageCompat.TYPE_STRING) message.data?.let { videoEditor.receive(it, reply) }
            }
        }
        workbench.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                GenerationService.update(this@MainActivity, 0, 0)
                nativeHttp.close()
                downloads.cancelActive()
                videoEditor.cancelAll()
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                return request.url.scheme != "https" || request.url.host != PREVIEW_HOST
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val scheme = request.url.scheme
                if (scheme == "blob" || scheme == "data") return null
                val nativePath = "https://$PREVIEW_HOST/_native/http/"
                val url = request.url.toString()
                if (url == "https://$PREVIEW_HOST/_native/device" && request.method == "GET") {
                    return WebResourceResponse("application/json", "utf-8", deviceInfo.byteInputStream())
                }
                if (url.startsWith("https://$PREVIEW_HOST/_native/media/")) return media.handle(request)
                if (url.startsWith("https://$PREVIEW_HOST/_native/video-edit/cache/")) return videoEditor.handleCacheRequest(request)
                if (url.startsWith(nativePath)) return nativeHttp.load(request, url.removePrefix(nativePath))
                return assets.shouldInterceptRequest(request.url)
                    ?: WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), "资源未找到".byteInputStream())
            }
        }
        surface = FrameLayout(this)
        configureSystemInsets()
        val systemDark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        updateSystemBars(getColor(R.color.splash_background), dark = systemDark)
        surface.addView(workbench, FrameLayout.LayoutParams(-1, -1))
        setContentView(surface)
        if (savedInstanceState == null || workbench.restoreState(savedInstanceState) == null) {
            workbench.loadUrl("https://$PREVIEW_HOST/index.html")
        }
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, ::goBackOrFinish)
        }
    }

    @Suppress("DEPRECATION")
    private fun configureSystemInsets() {
        window.isStatusBarContrastEnforced = false
        window.isNavigationBarContrastEnforced = false
        if (Build.VERSION.SDK_INT < 30) return

        window.setDecorFitsSystemWindows(false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        window.attributes = window.attributes.apply {
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        }
        surface.setOnApplyWindowInsetsListener { view, insets ->
            val handled = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime()
            val safe = insets.getInsets(handled)
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            // 父容器已完成避让，避免 WebView 重复添加安全区和键盘间距。
            WindowInsets.Builder(insets).setInsets(handled, Insets.NONE).setDisplayCutout(null).build()
        }
    }

    @Suppress("DEPRECATION")
    private fun updateSystemBars(background: Int, dark: Boolean) {
        surface.setBackgroundColor(background)
        workbench.setBackgroundColor(background)
        if (Build.VERSION.SDK_INT >= 30) {
            val flags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            window.insetsController?.setSystemBarsAppearance(if (dark) 0 else flags, flags)
        } else {
            window.statusBarColor = background
            window.navigationBarColor = background
            val flags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
            val current = window.decorView.systemUiVisibility
            window.decorView.systemUiVisibility = if (dark) current and flags.inv() else current or flags
        }
    }

    override fun onStart() {
        super.onStart()
        GenerationService.setBackground(this, false)
        VideoExportForegroundService.setBackground(this, false)
    }

    override fun onStop() {
        GenerationService.setBackground(this, true)
        VideoExportForegroundService.setBackground(this, true)
        super.onStop()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        capture.receive(intent)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString("formFactor", formFactor)
        workbench.saveState(outState)
        super.onSaveInstanceState(outState)
    }

    @Deprecated("WebView 文件选择器使用系统返回的文件授权")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (videoEditor.onActivityResult(requestCode, resultCode, data)) return
        capture.result(requestCode, resultCode, data)
        val scanned = IntentIntegrator.parseActivityResult(requestCode, resultCode, data)
        if (scanned != null) {
            val reply = lanScanReply
            lanScanReply = null
            if (scanned.contents != null) reply?.postMessage(scanned.contents)
            return
        }
        if (requestCode != PICK_WEB_FILES) return
        val selection = fileSelection
        fileSelection = null
        selection?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
    }

    @Suppress("DEPRECATION")
    private fun detectFormFactor(): String {
        val shortSide = if (Build.VERSION.SDK_INT >= 30) {
            val bounds = windowManager.maximumWindowMetrics.bounds
            minOf(bounds.width(), bounds.height())
        } else {
            val size = Point()
            windowManager.defaultDisplay.getRealSize(size)
            minOf(size.x, size.y)
        }
        return if (shortSide / resources.displayMetrics.density >= 600) "tablet" else "phone"
    }

    @Deprecated("预览应用通过此回调处理网页历史")
    override fun onBackPressed() {
        goBackOrFinish()
    }

    private fun goBackOrFinish() {
        if (workbench.canGoBack()) workbench.goBack() else finish()
    }

    private fun markSplashReady() {
        splashHandler.post {
            if (!keepSplashOnScreen || splashReleaseRunnable != null) return@post
            val elapsed = SystemClock.uptimeMillis() - splashShownAt
            val delay = (SPLASH_MIN_DURATION_MS - elapsed).coerceAtLeast(0L)
            val task = Runnable {
                splashHandler.removeCallbacks(splashTimeoutRunnable)
                splashReleaseRunnable = null
                keepSplashOnScreen = false
            }
            splashReleaseRunnable = task
            if (delay == 0L) task.run() else splashHandler.postDelayed(task, delay)
        }
    }

    override fun onDestroy() {
        splashHandler.removeCallbacks(splashTimeoutRunnable)
        splashReleaseRunnable?.let(splashHandler::removeCallbacks)
        splashReleaseRunnable = null
        keepSplashOnScreen = false
        GenerationService.update(this, 0, 0)
        nativeUpdate.close()
        fileSelection?.onReceiveValue(null)
        fileSelection = null
        nativeHttp.close()
        downloads.close()
        videoEditor.cancelAll()
        surface.removeView(workbench)
        workbench.destroy()
        super.onDestroy()
    }

    private companion object {
        const val PREVIEW_HOST = "canvas-preview.invalid"
        const val PICK_WEB_FILES = 1
        const val SPLASH_MIN_DURATION_MS = 400L
        const val SPLASH_MAX_TIMEOUT_MS = 5000L
        const val SPLASH_FADE_DURATION_MS = 240L
        val SYSTEM_BAR_APPEARANCE = Regex("(light|dark):#[0-9a-fA-F]{6}")
    }
}
