package com.syrtrader.app

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.Gravity
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import java.io.File

class NativeKycCameraActivity : ComponentActivity() {
    private lateinit var previewView: PreviewView
    private lateinit var imageCapture: ImageCapture
    private lateinit var outputFile: File

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val path = intent.getStringExtra(EXTRA_OUTPUT_PATH)
        if (path.isNullOrBlank()) { setResult(RESULT_CANCELED); finish(); return }
        outputFile = File(path)
        val root = FrameLayout(this).apply { setBackgroundColor(android.graphics.Color.BLACK) }
        previewView = PreviewView(this).apply { scaleType = PreviewView.ScaleType.FILL_CENTER }
        root.addView(previewView, FrameLayout.LayoutParams(-1, -1))
        val heading = TextView(this).apply {
            text = "تصوير مستند التوثيق"
            textSize = 18f
            gravity = Gravity.CENTER
            setTextColor(-1)
            setPadding(20, 22, 20, 22)
            setBackgroundColor(0x9908101b.toInt())
        }
        root.addView(heading, FrameLayout.LayoutParams(-1, -2, Gravity.TOP))
        val capture = TextView(this).apply {
            text = "التقاط الصورة"
            textSize = 17f
            gravity = Gravity.CENTER
            setTextColor(0xff08121b.toInt())
            setPadding(34, 18, 34, 18)
            setBackgroundColor(0xff27f0bd.toInt())
            setOnClickListener { takePhoto(this) }
        }
        root.addView(capture, FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply {
            bottomMargin = (30 * resources.displayMetrics.density).toInt()
        })
        setContentView(root)
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) startCamera()
        else ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.CAMERA), REQUEST_CAMERA)
    }

    private fun startCamera() {
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            if (isFinishing) return@addListener
            val provider = future.get()
            val preview = Preview.Builder().build().also { it.setSurfaceProvider(previewView.surfaceProvider) }
            imageCapture = ImageCapture.Builder()
                .setCaptureMode(ImageCapture.CAPTURE_MODE_MAXIMIZE_QUALITY)
                .setJpegQuality(95)
                .build()
            try {
                provider.unbindAll()
                provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, preview, imageCapture)
            } catch (_: Exception) { setResult(RESULT_CANCELED); finish() }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun takePhoto(button: TextView) {
        if (!::imageCapture.isInitialized) return
        button.isEnabled = false
        val options = ImageCapture.OutputFileOptions.Builder(outputFile).build()
        imageCapture.takePicture(options, ContextCompat.getMainExecutor(this), object : ImageCapture.OnImageSavedCallback {
            override fun onImageSaved(result: ImageCapture.OutputFileResults) {
                setResult(RESULT_OK)
                finish()
            }
            override fun onError(exception: ImageCaptureException) {
                button.isEnabled = true
                button.text = "تعذّر التصوير، حاول مجدداً"
            }
        })
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_CAMERA && grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) startCamera()
        else { setResult(RESULT_CANCELED); finish() }
    }

    companion object {
        const val EXTRA_OUTPUT_PATH = "com.syrtrader.app.EXTRA_OUTPUT_PATH"
        private const val REQUEST_CAMERA = 7105
    }
}