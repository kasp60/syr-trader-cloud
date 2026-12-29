package com.syrtrader.app

import android.Manifest
import android.media.MediaPlayer
import android.util.Base64
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.SafeBrowsingResponse
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ProgressBar
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.ComponentActivity
import androidx.core.content.FileProvider
import androidx.core.content.ContextCompat
import androidx.core.content.PermissionChecker
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.File
import java.io.FileOutputStream
import java.util.Locale

private const val SITE_URL = "https://syr-trader-cloud.syrtrader.workers.dev/"
private const val SITE_HOST = "syr-trader-cloud.syrtrader.workers.dev"

class MainActivity : ComponentActivity() {
    private lateinit var webView: WebView
    private lateinit var progressBar: ProgressBar
    private var filePathCallback: android.webkit.ValueCallback<Array<Uri>>? = null
    private var pendingCameraUri: Uri? = null
    private var pendingWebPermission: PermissionRequest? = null
    private var navigationBarInsetPx: Int = 0

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = filePathCallback
            filePathCallback = null
            val cameraUri = pendingCameraUri
            pendingCameraUri = null

            if (callback != null) {
                val selected = if (result.resultCode == RESULT_OK) {
                    val fromCamera = cameraUri?.takeIf { uri ->
                        runCatching {
                            contentResolver.openFileDescriptor(uri, "r")?.use { it.statSize > 0L } == true
                        }.getOrDefault(false)
                    }
                    fromCamera?.let { arrayOf(it) }
                        ?: result.data?.let { data ->
                            data.clipData?.let { clip ->
                                Array(clip.itemCount) { index -> clip.getItemAt(index).uri }
                            } ?: data.data?.let { arrayOf(it) }
                        }
                } else null
                callback.onReceiveValue(selected)
            }
            if (result.resultCode != RESULT_OK) cameraUri?.let(::deleteCaptureFile)
        }

    private val cameraPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val request = pendingWebPermission
            pendingWebPermission = null
            if (request == null) return@registerForActivityResult
            if (granted && request.origin.host == SITE_HOST) {
                val cameraResources = request.resources.filter {
                    it == PermissionRequest.RESOURCE_VIDEO_CAPTURE
                }.toTypedArray()
                if (cameraResources.isNotEmpty()) request.grant(cameraResources) else request.deny()
            } else {
                request.deny()
                Toast.makeText(this, "يلزم السماح باستخدام الكاميرا من إعدادات الهاتف", Toast.LENGTH_SHORT).show()
            }
        }


    private val qrScannerLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            if (result.resultCode == RESULT_OK) {
                val value = result.data?.getStringExtra(NativeQrScannerActivity.EXTRA_QR_VALUE).orEmpty()
                val quoted = org.json.JSONObject.quote(value)
                if (::webView.isInitialized && value.isNotBlank()) {
                    webView.post {
                        webView.evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('lirtak:qr-result',{detail:{value:$quoted}}));",
                            null
                        )
                    }
                }
            }
        }

    private inner class NativeBridge {
        @JavascriptInterface
        fun scanQr() {
            runOnUiThread {
                if (!isFinishing) qrScannerLauncher.launch(Intent(this@MainActivity, NativeQrScannerActivity::class.java))
            }
        }

        @JavascriptInterface
        fun playSound(name: String) {
            if (name != "trade" && name != "receive") return
            runOnUiThread {
                runCatching {
                    val soundDir = File(cacheDir, "ui-sounds").apply { mkdirs() }
                    val soundFile = File(soundDir, "$name.wav")
                    if (!soundFile.exists()) {
                        val encoded = assets.open("audio/$name.wav.b64").bufferedReader().use { it.readText() }
                        val decoded = Base64.decode(encoded, Base64.DEFAULT)
                        FileOutputStream(soundFile).use { it.write(decoded) }
                    }
                    MediaPlayer().apply {
                        setDataSource(soundFile.absolutePath)
                        setOnCompletionListener { it.release() }
                        setOnErrorListener { player, _, _ -> player.release(); true }
                        prepare()
                        start()
                    }
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = android.graphics.Color.TRANSPARENT
        window.navigationBarColor = android.graphics.Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        window.setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)

        val root = FrameLayout(this).apply {
            setBackgroundColor(android.graphics.Color.rgb(10, 17, 27))
        }
        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(android.graphics.Color.rgb(10, 17, 27))
            overScrollMode = View.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                loadsImagesAutomatically = true
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                allowFileAccess = false
                allowContentAccess = true
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
                builtInZoomControls = false
                displayZoomControls = false
                setSupportZoom(false)
                mediaPlaybackRequiresUserGesture = true
                cacheMode = WebSettings.LOAD_DEFAULT
            }
        }

        webView.addJavascriptInterface(NativeBridge(), "LirtakNative")

        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            isIndeterminate = false
            max = 100
            progress = 0
            progressTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.rgb(39, 240, 189))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                (3 * resources.displayMetrics.density).toInt().coerceAtLeast(2),
                android.view.Gravity.TOP
            )
        }

        root.addView(webView)
        root.addView(progressBar)
        setContentView(root)

        // Equivalent to statusBarsPadding()/navigationBarsPadding(): keep the whole web viewport
        // below the system bars so the site's own header and logo are never covered.
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            navigationBarInsetPx = bars.bottom
            (webView.layoutParams as FrameLayout.LayoutParams).apply {
                topMargin = bars.top
                bottomMargin = 0
            }.also { webView.layoutParams = it }
            webView.evaluateJavascript("document.documentElement.style.setProperty('--lirtak-navigation-inset', '${bars.bottom}px')", null)
            (progressBar.layoutParams as FrameLayout.LayoutParams).apply {
                topMargin = bars.top
            }.also { progressBar.layoutParams = it }
            insets
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                return interceptBundledAsset(request)
            }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                return routeUrl(request.url)
            }

            @Suppress("DEPRECATION")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean =
                routeUrl(Uri.parse(url))

            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                view.evaluateJavascript("document.documentElement.style.setProperty('--lirtak-navigation-inset', '${navigationBarInsetPx}px')", null)
            }

            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: android.net.http.SslError) {
                handler.cancel()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) {
                    Toast.makeText(this@MainActivity, "تعذر الاتصال بليرتك. تحقق من الإنترنت ثم أعد المحاولة.", Toast.LENGTH_LONG).show()
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progressBar.progress = newProgress
                progressBar.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }

            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: android.webkit.ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                return launchFileChooser(fileChooserParams)
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    if (request.origin.host != SITE_HOST) {
                        request.deny()
                        return@runOnUiThread
                    }
                    val wantsCamera = request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                    if (!wantsCamera) {
                        request.deny()
                    } else if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) == PermissionChecker.PERMISSION_GRANTED) {
                        request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                    } else {
                        pendingWebPermission?.deny()
                        pendingWebPermission = request
                        cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                    }
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                if (pendingWebPermission == request) pendingWebPermission = null
            }
        }

        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, false)
        }

        if (savedInstanceState != null && webView.restoreState(savedInstanceState) != null) {
            // Restore the previous page and its navigation state.
        } else {
            webView.loadUrl(SITE_URL)
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (::webView.isInitialized && webView.canGoBack()) webView.goBack()
                else finish()
            }
        })
    }


    /**
     * Serve the production LIRTAK UI and QR libraries from APK assets while retaining
     * the production HTTPS origin. Relative /api requests, cookies and live data stay
     * same-origin with the Cloudflare Worker.
     */
    private fun interceptBundledAsset(request: WebResourceRequest): WebResourceResponse? {
        if (!request.method.equals("GET", ignoreCase = true) || request.url.host != SITE_HOST) return null
        val assetPath = when (request.url.encodedPath) {
            "/", "/index.html" -> "index.html"
            "/markets.html" -> "markets.html"
            "/manifest.webmanifest" -> "manifest.webmanifest"
            "/icons/icon-192.svg" -> "icons/icon-192.svg"
            "/icons/icon-512.svg" -> "icons/icon-512.svg"
            "/native-assets/jsQR.js" -> "jsQR.js"
            "/native-assets/html5-qrcode.min.js" -> "html5-qrcode.min.js"
            "/native-assets/qrcode.min.js" -> "qrcode.min.js"
            "/native-assets/lightweight-charts.js" -> "lightweight-charts.js"
            "/native-assets/fonts/NotoSansArabic.ttf" -> "fonts/NotoSansArabic.ttf.b64"
            "/native-assets/fonts/Inter.ttf" -> "fonts/Inter.ttf.b64"
            else -> return null
        }
        val mimeType = when {
            assetPath.endsWith(".html") -> "text/html"
            assetPath.endsWith(".js") -> "application/javascript"
            assetPath.endsWith(".svg") -> "image/svg+xml"
            assetPath.endsWith(".webmanifest") -> "application/manifest+json"
            assetPath.startsWith("fonts/") -> "font/ttf"
            else -> "application/octet-stream"
        }
        return try {
            val cacheControl = if (assetPath.endsWith(".html")) "no-store" else "public, max-age=31536000"
            val stream = if (assetPath.startsWith("fonts/")) {
                val encoded = assets.open(assetPath).bufferedReader().use { it.readText() }
                java.io.ByteArrayInputStream(Base64.decode(encoded, Base64.DEFAULT))
            } else assets.open("web/$assetPath")
            WebResourceResponse(mimeType, if (assetPath.startsWith("fonts/")) null else "UTF-8", 200, "OK", mapOf("Cache-Control" to cacheControl), stream)
        } catch (_: Exception) {
            null
        }
    }

    private fun routeUrl(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase(Locale.ROOT).orEmpty()
        if (scheme == "https" && uri.host == SITE_HOST) return false
        if (scheme == "http" && uri.host == SITE_HOST) {
            webView.loadUrl(SITE_URL)
            return true
        }
        if (scheme == "https" || scheme == "http" || scheme == "tel" ||
            scheme == "mailto" || scheme == "sms" || scheme == "geo"
        ) {
            return try {
                startActivity(Intent(Intent.ACTION_VIEW, uri))
                true
            } catch (_: Exception) {
                Toast.makeText(this, "لا يوجد تطبيق مناسب لفتح الرابط", Toast.LENGTH_SHORT).show()
                true
            }
        }
        return true
    }

    private fun launchFileChooser(params: WebChromeClient.FileChooserParams): Boolean {
        return try {
            val acceptedTypes = params.acceptTypes
                .flatMap { it.split(",") }
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .distinct()
            val mimeTypes = acceptedTypes.ifEmpty { listOf("*/*") }
            val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = if (mimeTypes.size == 1) mimeTypes.first() else "*/*"
                if (mimeTypes.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toTypedArray())
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }

            val initialIntents = mutableListOf<Intent>()
            if (mimeTypes.any { it == "*/*" || it.startsWith("image/") }) {
                val cameraIntent = createCameraIntent()
                if (cameraIntent != null) initialIntents += cameraIntent
            }
            val chooser = Intent.createChooser(picker, "اختر ملفاً أو التقط صورة").apply {
                if (initialIntents.isNotEmpty()) {
                    putExtra(Intent.EXTRA_INITIAL_INTENTS, initialIntents.toTypedArray())
                }
            }
            fileChooserLauncher.launch(chooser)
            true
        } catch (_: Exception) {
            filePathCallback?.onReceiveValue(null)
            filePathCallback = null
            false
        }
    }

    private fun createCameraIntent(): Intent? {
        val captureDir = File(cacheDir, "kyc").apply { mkdirs() }
        val captureFile = File.createTempFile("lirtak-kyc-", ".jpg", captureDir)
        val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", captureFile)
        pendingCameraUri = uri
        return Intent(this, NativeKycCameraActivity::class.java).apply {
            putExtra(NativeKycCameraActivity.EXTRA_OUTPUT_PATH, captureFile.absolutePath)
        }
    }

    private fun deleteCaptureFile(uri: Uri) {
        runCatching {
            val fileName = uri.lastPathSegment ?: return
            File(cacheDir, "kyc/$fileName").delete()
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        if (::webView.isInitialized) webView.saveState(outState)
        super.onSaveInstanceState(outState)
    }

    override fun onPause() {
        if (::webView.isInitialized) {
            webView.onPause()
            CookieManager.getInstance().flush()
        }
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) webView.onResume()
    }

    override fun onDestroy() {
        if (::webView.isInitialized) {
            filePathCallback?.onReceiveValue(null)
            filePathCallback = null
            pendingWebPermission?.deny()
            pendingWebPermission = null
            webView.stopLoading()
            webView.webChromeClient = null
            webView.webViewClient = WebViewClient()
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.destroy()
        }
        super.onDestroy()
    }
}
