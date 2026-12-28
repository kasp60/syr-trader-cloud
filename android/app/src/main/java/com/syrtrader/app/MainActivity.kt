package com.syrtrader.app

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.content.ContentValues
import android.provider.MediaStore
import android.os.Build
import android.os.Bundle
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.PermissionRequest
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.view.View
import android.view.WindowManager

class MainActivity : Activity() {
    private lateinit var webView: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private val filePickerRequest = 701
    private val cameraCaptureRequest = 702
    private var pendingCameraUri: Uri? = null
    private var pendingWebCameraPermission: PermissionRequest? = null
    private val webCameraPermissionRequest = 703

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = android.graphics.Color.rgb(8, 15, 28)
        window.navigationBarColor = android.graphics.Color.rgb(8, 15, 28)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)

        CookieManager.getInstance().setAcceptCookie(true)

        webView = WebView(this)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)
        webView.setBackgroundColor(android.graphics.Color.rgb(8, 15, 28))
        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.settings.databaseEnabled = true
        webView.settings.allowFileAccess = false
        webView.settings.allowContentAccess = true
        webView.settings.javaScriptCanOpenWindowsAutomatically = true
        webView.settings.setSupportMultipleWindows(true)
        webView.settings.loadsImagesAutomatically = true
        webView.settings.useWideViewPort = true
        webView.settings.loadWithOverviewMode = true

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                val host = uri.host.orEmpty()
                return if (host == "syr-trader-cloud.syrtrader.workers.dev") {
                    false
                } else {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (_: Exception) { }
                    true
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    val allowedOrigin = request.origin.host == "syr-trader-cloud.syrtrader.workers.dev"
                    val requestsCamera = request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                    if (!allowedOrigin || !requestsCamera) {
                        request.deny()
                        return@runOnUiThread
                    }
                    if (checkSelfPermission(android.Manifest.permission.CAMERA) == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                        request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                    } else {
                        pendingWebCameraPermission?.deny()
                        pendingWebCameraPermission = request
                        requestPermissions(arrayOf(android.Manifest.permission.CAMERA), webCameraPermissionRequest)
                    }
                }
            }

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams
            ): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                return try {
                    if (params.isCaptureEnabled) {
                        val cameraIntent = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                        if (cameraIntent.resolveActivity(packageManager) != null) {
                            val values = ContentValues().apply {
                                put(MediaStore.Images.Media.DISPLAY_NAME, "lirtak-qr-${System.currentTimeMillis()}.jpg")
                                put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg")
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                                    put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/LIRTAK")
                                }
                            }
                            pendingCameraUri = contentResolver.insert(
                                MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values
                            )
                            val outputUri = pendingCameraUri
                            if (outputUri != null) {
                                cameraIntent.putExtra(MediaStore.EXTRA_OUTPUT, outputUri)
                                cameraIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                                cameraIntent.clipData = android.content.ClipData.newRawUri("LIRTAK camera output", outputUri)
                                startActivityForResult(cameraIntent, cameraCaptureRequest)
                                return true
                            }
                        }
                    }
                    startActivityForResult(params.createIntent(), filePickerRequest)
                    true
                } catch (_: Exception) {
                    pendingCameraUri?.let { contentResolver.delete(it, null, null) }
                    pendingCameraUri = null
                    filePathCallback = null
                    false
                }
            }
        }

        webView.isFocusable = true
        webView.isFocusableInTouchMode = true
        setContentView(webView)
        if (savedInstanceState == null) {
            webView.loadUrl("https://syr-trader-cloud.syrtrader.workers.dev")
        } else {
            webView.restoreState(savedInstanceState)
        }
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) {
            webView.post {
                webView.evaluateJavascript("window.dispatchEvent(new Event('appresume'));", null)
            }
        }
    }

    @Deprecated("Deprecated in Android API, retained for broad device compatibility")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == cameraCaptureRequest) {
            val capturedUri = pendingCameraUri
            val hasImage = resultCode == RESULT_OK && capturedUri != null && try {
                contentResolver.openFileDescriptor(capturedUri, "r")?.use { it.statSize > 0 } == true
            } catch (_: Exception) { false }
            filePathCallback?.onReceiveValue(if (hasImage) arrayOf(capturedUri!!) else null)
            if (!hasImage) capturedUri?.let { contentResolver.delete(it, null, null) }
            pendingCameraUri = null
            filePathCallback = null
        } else if (requestCode == filePickerRequest) {
            val result = if (resultCode == RESULT_OK) {
                WebChromeClient.FileChooserParams.parseResult(resultCode, data)
            } else null
            filePathCallback?.onReceiveValue(result)
            filePathCallback = null
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == webCameraPermissionRequest) {
            val request = pendingWebCameraPermission
            pendingWebCameraPermission = null
            if (request != null) {
                if (grantResults.isNotEmpty() && grantResults[0] == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                } else {
                    request.deny()
                }
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        webView.saveState(outState)
        super.onSaveInstanceState(outState)
    }

    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) webView.goBack()
        else super.onBackPressed()
    }

    override fun onDestroy() {
        pendingWebCameraPermission?.deny()
        pendingWebCameraPermission = null
        if (::webView.isInitialized) {
            webView.stopLoading()
            webView.destroy()
        }
        super.onDestroy()
    }
}
