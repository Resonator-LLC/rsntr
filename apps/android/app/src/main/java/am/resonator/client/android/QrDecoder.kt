// Reads a QR code out of a camera frame, with ZXing's core (plain Java,
// Apache-2.0; no Google services on the phone). The pairing link it may
// hold is never logged.

package am.resonator.client.android

import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader

object QrDecoder {
    private const val LINK_MAX = 4096
    private val hints = mapOf(DecodeHintType.TRY_HARDER to true)

    /**
     * The text of the QR code in a frame, or null. `luminance` is the
     * frame's brightness, one byte per pixel, row after row (the Y plane
     * of a camera image without its row padding).
     */
    fun decode(luminance: ByteArray, width: Int, height: Int): String? {
        if (width <= 0 || height <= 0 || luminance.size < width * height) return null
        val source = PlanarYUVLuminanceSource(luminance, width, height, 0, 0, width, height, false)
        return try {
            QRCodeReader().decode(BinaryBitmap(HybridBinarizer(source)), hints).text
        } catch (_: ReaderException) {
            null
        }
    }

    /** The pairing link in a scanned text, or null if it is something else. */
    fun pairLink(text: String?): String? =
        text?.trim()?.takeIf { it.startsWith("resonator:pair/") && it.length <= LINK_MAX }
}
