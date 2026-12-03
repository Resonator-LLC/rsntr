// Scans the pairing QR code of the person's other device: the camera
// (Camera2) in a preview, each frame read by QrDecoder. It ends with the
// `resonator:pair/...` link as its result, or cancelled. Frames stay in
// memory and the link is never logged.

package am.resonator.client.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.ImageFormat
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.ImageReader
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Size
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs

class ScanActivity : Activity(), TextureView.SurfaceTextureListener {

    private lateinit var preview: TextureView
    private lateinit var hint: TextView
    private lateinit var thread: HandlerThread
    private lateinit var handler: Handler
    private var camera: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var reader: ImageReader? = null
    private var opening = false
    private var resumed = false
    private var asked = false

    /** Set on the camera thread once a link was read; read there only. */
    private var found = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        thread = HandlerThread("resonator-scan").apply { start() }
        handler = Handler(thread.looper)
        val density = resources.displayMetrics.density
        fun px(dp: Int) = (dp * density).toInt()
        preview = TextureView(this).apply { surfaceTextureListener = this@ScanActivity }
        hint = TextView(this).apply {
            text = getString(R.string.scan_hint)
            setTextAppearance(android.R.style.TextAppearance_Material_Body1)
            setTextColor(0xFFFFFFFF.toInt())
            gravity = Gravity.CENTER
            setPadding(px(24), px(16), px(24), px(16))
        }
        val cancel = Button(this).apply {
            text = getString(android.R.string.cancel)
            setOnClickListener { finish() }
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundColor(0xB0000000.toInt())
            setPadding(0, 0, 0, px(16))
            addView(hint, LinearLayout.LayoutParams(MATCH, WRAP))
            addView(cancel, LinearLayout.LayoutParams(WRAP, WRAP))
        }
        val root = FrameLayout(this).apply {
            setBackgroundColor(0xFF000000.toInt())
            fitsSystemWindows = true
            addView(preview, FrameLayout.LayoutParams(MATCH, MATCH, Gravity.CENTER))
            addView(bar, FrameLayout.LayoutParams(MATCH, WRAP, Gravity.BOTTOM))
        }
        setContentView(root)
        setResult(RESULT_CANCELED)
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            open()
        } else if (!asked) {
            asked = true
            requestPermissions(arrayOf(Manifest.permission.CAMERA), CAMERA)
        } else {
            hint.text = getString(R.string.scan_no_camera)
        }
    }

    override fun onPause() {
        resumed = false
        close()
        super.onPause()
    }

    override fun onDestroy() {
        thread.quitSafely()
        super.onDestroy()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, results: IntArray) {
        // onResume follows and opens the camera, or says why not.
        if (requestCode != CAMERA) super.onRequestPermissionsResult(requestCode, permissions, results)
    }

    override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) = open()

    override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {}

    override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean {
        close()
        return true
    }

    override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {}

    /** Opens the back camera once the permission and the preview are there. */
    @SuppressLint("MissingPermission")
    private fun open() {
        if (!resumed || opening || camera != null || !preview.isAvailable) return
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return
        val manager = getSystemService(Context.CAMERA_SERVICE) as CameraManager
        try {
            val id = manager.cameraIdList.firstOrNull {
                manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) ==
                    CameraCharacteristics.LENS_FACING_BACK
            } ?: manager.cameraIdList.firstOrNull() ?: return noCamera()
            val sizes = manager.getCameraCharacteristics(id)
                .get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
                ?.getOutputSizes(ImageFormat.YUV_420_888)
            val size = frameSize(sizes?.map { it.width to it.height } ?: emptyList())
                ?.let { Size(it.first, it.second) } ?: return noCamera()
            opening = true
            manager.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(device: CameraDevice) {
                    runOnUiThread {
                        opening = false
                        if (resumed && preview.isAvailable) {
                            camera = device
                            start(device, size)
                        } else {
                            device.close()
                        }
                    }
                }

                override fun onDisconnected(device: CameraDevice) {
                    device.close()
                    runOnUiThread {
                        opening = false
                        if (camera === device) camera = null
                    }
                }

                override fun onError(device: CameraDevice, error: Int) {
                    device.close()
                    runOnUiThread {
                        opening = false
                        if (camera === device) camera = null
                        noCamera()
                    }
                }
            }, handler)
        } catch (_: CameraAccessException) {
            opening = false
            noCamera()
        } catch (_: SecurityException) {
            opening = false
            noCamera()
        }
    }

    private fun noCamera() {
        hint.text = getString(R.string.scan_no_camera)
    }

    /** The preview and the frames to read, both from one repeating request. */
    private fun start(device: CameraDevice, size: Size) {
        val texture = preview.surfaceTexture ?: return
        texture.setDefaultBufferSize(size.width, size.height)
        fit(size)
        val shown = Surface(texture)
        val frames = ImageReader.newInstance(size.width, size.height, ImageFormat.YUV_420_888, 2)
        reader = frames
        frames.setOnImageAvailableListener({ source -> read(source) }, handler)
        try {
            val request = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(shown)
                addTarget(frames.surface)
                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
            }
            // The list form works on every supported Android (8 and later).
            @Suppress("DEPRECATION")
            device.createCaptureSession(
                listOf(shown, frames.surface),
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(configured: CameraCaptureSession) {
                        try {
                            configured.setRepeatingRequest(request.build(), null, handler)
                            session = configured
                        } catch (_: CameraAccessException) {
                        } catch (_: IllegalStateException) {
                            // The camera was closed in between.
                        }
                    }

                    override fun onConfigureFailed(failed: CameraCaptureSession) {
                        runOnUiThread { noCamera() }
                    }
                },
                handler,
            )
        } catch (_: CameraAccessException) {
            noCamera()
        } catch (_: IllegalStateException) {
            noCamera()
        }
    }

    /**
     * Sizes the preview to the frame's shape (the sensor's long side is
     * the screen's height in portrait), so the picture is not stretched.
     */
    private fun fit(size: Size) {
        val parent = preview.parent as? ViewGroup ?: return
        if (parent.width == 0 || parent.height == 0) return
        val portrait = parent.height >= parent.width
        val ratio = if (portrait) size.width.toFloat() / size.height else size.height.toFloat() / size.width
        var width = parent.width
        var height = (width * ratio).toInt()
        if (height < parent.height) {
            height = parent.height
            width = (height / ratio).toInt()
        }
        preview.layoutParams = FrameLayout.LayoutParams(width, height, Gravity.CENTER)
    }

    /** On the camera thread: reads one frame; ends the activity on a pairing link. */
    private fun read(source: ImageReader) {
        val image = try {
            source.acquireLatestImage()
        } catch (_: IllegalStateException) {
            null
        } ?: return
        try {
            if (found) return
            val plane = image.planes[0]
            val width = image.width
            val height = image.height
            val buffer = plane.buffer
            val stride = plane.rowStride
            val luminance = ByteArray(width * height)
            for (row in 0 until height) {
                val start = row * stride
                if (start + width > buffer.limit()) return
                buffer.position(start)
                buffer.get(luminance, row * width, width)
            }
            val link = QrDecoder.pairLink(QrDecoder.decode(luminance, width, height)) ?: return
            found = true
            runOnUiThread {
                setResult(RESULT_OK, Intent().putExtra(EXTRA_LINK, link))
                finish()
            }
        } finally {
            image.close()
        }
    }

    private fun close() {
        runCatching { session?.close() }
        session = null
        runCatching { camera?.close() }
        camera = null
        val frames = reader
        reader = null
        // After the camera thread has finished the frame it reads.
        if (frames != null) handler.post { runCatching { frames.close() } }
    }

    companion object {
        const val EXTRA_LINK = "link"
        private const val CAMERA = 1
        private const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
        private const val WRAP = ViewGroup.LayoutParams.WRAP_CONTENT

        /**
         * The frame size to ask the camera for: the one nearest to
         * 1280x720, which is plenty for a QR code and quick to read.
         */
        fun frameSize(sizes: List<Pair<Int, Int>>): Pair<Int, Int>? =
            sizes.filter { it.first > 0 && it.second > 0 }
                .minByOrNull { abs(it.first * it.second - 1280 * 720) }
    }
}
