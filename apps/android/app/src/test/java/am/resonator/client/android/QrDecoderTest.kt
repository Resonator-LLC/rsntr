package am.resonator.client.android

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QrDecoderTest {
    /** A frame as the camera gives it: the code drawn dark on light. */
    private fun frame(text: String, side: Int): ByteArray {
        val matrix = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, side, side)
        return ByteArray(side * side) { i -> if (matrix.get(i % side, i / side)) 0x10 else 0xF0.toByte() }
    }

    @Test
    fun readsAPairingLink() {
        // Not a real invitation.
        val link = "resonator:pair/test-only-0123456789abcdefghijklmnopqrstuvwxyz"
        assertEquals(link, QrDecoder.pairLink(QrDecoder.decode(frame(link, 400), 400, 400)))
    }

    @Test
    fun aFrameWithoutACodeGivesNothing() {
        assertNull(QrDecoder.decode(ByteArray(200 * 200) { 0x70 }, 200, 200))
        assertNull(QrDecoder.decode(ByteArray(10), 200, 200))
        assertNull(QrDecoder.decode(ByteArray(0), 0, 0))
    }

    @Test
    fun onlyPairingLinksAreTaken() {
        val other = "https://example.com/"
        assertEquals(other, QrDecoder.decode(frame(other, 300), 300, 300))
        assertNull(QrDecoder.pairLink(other))
        assertNull(QrDecoder.pairLink(null))
        assertNull(QrDecoder.pairLink("resonator:contact/me@example.com"))
        assertEquals("resonator:pair/abc", QrDecoder.pairLink("  resonator:pair/abc\n"))
        assertNull(QrDecoder.pairLink("resonator:pair/" + "x".repeat(5000)))
    }

    @Test
    fun asksTheCameraForAFrameNearHd() {
        assertEquals(1280 to 720, ScanActivity.frameSize(listOf(4000 to 3000, 1920 to 1080, 1280 to 720, 640 to 480)))
        assertEquals(640 to 480, ScanActivity.frameSize(listOf(640 to 480, 320 to 240)))
        assertNull(ScanActivity.frameSize(emptyList()))
    }
}
