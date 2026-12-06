package com.poracode.app.ui.richchat

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.util.Base64
import com.poracode.app.chat.RichImagePolicy
import com.poracode.app.chat.RichInlineImageKind
import com.poracode.app.transport.richchat.MAX_IMAGE_RESPONSE_BYTES
import java.nio.ByteBuffer
import kotlin.math.sqrt

internal fun inlineBytes(value: String): ByteArray? {
    val classification = RichImagePolicy.classify(value) ?: return null
    if (classification.kind == RichInlineImageKind.RAW_SVG) return null
    val encoded = if (classification.kind == RichInlineImageKind.DATA_URL) {
        val comma = value.indexOf(',')
        if (comma < 0 || !value.substring(0, comma).contains(";base64", ignoreCase = true)) {
            return null
        }
        value.substring(comma + 1)
    } else {
        value
    }
    if (encoded.length.toLong() > MAX_BASE64_CHARACTERS) return null
    return runCatching { Base64.decode(encoded, Base64.DEFAULT) }.getOrNull()
}

/**
 * Size to decode an image at so that its longest edge is at most [maxEdge] and
 * its area at most [maxPixels], preserving aspect ratio. Returns the source
 * size when it already fits.
 */
private fun boundedTargetSize(width: Int, height: Int, maxEdge: Int, maxPixels: Long): Pair<Int, Int> {
    if (width <= 0 || height <= 0) return width.coerceAtLeast(1) to height.coerceAtLeast(1)
    val scale = minOf(
        1.0,
        maxEdge.toDouble() / maxOf(width, height),
        sqrt(maxPixels.toDouble() / (width.toDouble() * height)),
    )
    return (width * scale).toInt().coerceAtLeast(1) to (height * scale).toInt().coerceAtLeast(1)
}

/** Lightbox stage decode target: [MAX_LIGHTBOX_BITMAP_EDGE] edge and [MAX_LIGHTBOX_BITMAP_PIXELS] area budget. */
internal fun lightboxDecodeTargetSize(width: Int, height: Int): Pair<Int, Int> =
    boundedTargetSize(width, height, MAX_LIGHTBOX_BITMAP_EDGE, MAX_LIGHTBOX_BITMAP_PIXELS)

/**
 * Highest pinch zoom for a stage bitmap: twice the scale at which one bitmap
 * pixel spans one dp, clamped to [LIGHTBOX_MIN_MAX_ZOOM]..[LIGHTBOX_MAX_ZOOM].
 * Sizes are in px except [density] (px per dp); the stage is the area available
 * to the fitted image. Non-positive input yields the default cap.
 */
internal fun lightboxMaxZoom(
    bitmapWidth: Int,
    bitmapHeight: Int,
    stageWidthPx: Float,
    stageHeightPx: Float,
    density: Float,
): Float {
    if (bitmapWidth <= 0 || bitmapHeight <= 0 || stageWidthPx <= 0f || stageHeightPx <= 0f || density <= 0f) {
        return LIGHTBOX_MIN_MAX_ZOOM
    }
    val fittedWidthPx = minOf(stageWidthPx, stageHeightPx * bitmapWidth / bitmapHeight)
    val fittedWidthDp = fittedWidthPx / density
    val nativeScale = bitmapWidth / fittedWidthDp
    return (nativeScale * 2f).coerceIn(LIGHTBOX_MIN_MAX_ZOOM, LIGHTBOX_MAX_ZOOM)
}

/**
 * Pixel budget for a lightbox bitmap that costs [bytesPerPixel] bytes per pixel:
 * [MAX_LIGHTBOX_BITMAP_PIXELS], lowered so the allocation stays within
 * [MAX_LIGHTBOX_BITMAP_BYTES]. A non-positive [bytesPerPixel] is treated as 1.
 */
internal fun lightboxPixelBudget(bytesPerPixel: Int): Long =
    minOf(MAX_LIGHTBOX_BITMAP_PIXELS, MAX_LIGHTBOX_BITMAP_BYTES / bytesPerPixel.coerceAtLeast(1))

/**
 * Decodes the original within the lightbox budget. High-precision sources (for
 * example 16-bit PNGs decode to `RGBA_F16`, 8 bytes per pixel) can exceed
 * [MAX_LIGHTBOX_BITMAP_BYTES] at the pixel budget, and `RecordingCanvas` refuses
 * to draw bitmaps over 100 MiB, so such a result is re-decoded once at a pixel
 * budget derived from its measured bytes per pixel.
 */
internal fun decodeForLightbox(bytes: ByteArray): Bitmap? {
    val first = decodeSampled(bytes, MAX_LIGHTBOX_BITMAP_EDGE, MAX_LIGHTBOX_BITMAP_PIXELS) ?: return null
    if (first.allocationByteCount.toLong() <= MAX_LIGHTBOX_BITMAP_BYTES) return first
    val pixels = (first.width.toLong() * first.height).coerceAtLeast(1L)
    val bytesPerPixel = (first.allocationByteCount.toLong() / pixels).coerceAtLeast(1L).toInt()
    first.recycle()
    val second = decodeSampled(bytes, MAX_LIGHTBOX_BITMAP_EDGE, lightboxPixelBudget(bytesPerPixel)) ?: return null
    if (second.allocationByteCount.toLong() > MAX_LIGHTBOX_BITMAP_BYTES) {
        second.recycle()
        return null
    }
    return second
}

internal fun decodeSampled(bytes: ByteArray, maxEdge: Int, maxPixels: Long = Long.MAX_VALUE): Bitmap? {
    if (bytes.isEmpty()) return null
    runCatching {
        val source = ImageDecoder.createSource(ByteBuffer.wrap(bytes))
        return ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            val width = info.size.width
            val height = info.size.height
            val (targetWidth, targetHeight) = boundedTargetSize(width, height, maxEdge, maxPixels)
            if (targetWidth != width || targetHeight != height) {
                decoder.setTargetSize(targetWidth, targetHeight)
            }
        }
    }
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    var sample = 1
    while (!fitsBudget(bounds.outWidth / sample, bounds.outHeight / sample, maxEdge, maxPixels)) {
        sample *= 2
    }
    return BitmapFactory.decodeByteArray(
        bytes,
        0,
        bytes.size,
        BitmapFactory.Options().apply {
            inSampleSize = sample
            // Never let a high-precision source decode to RGBA_F16 (8 bytes per pixel).
            inPreferredConfig = Bitmap.Config.ARGB_8888
        },
    )
}

private fun fitsBudget(width: Int, height: Int, maxEdge: Int, maxPixels: Long): Boolean =
    maxOf(width, height) <= maxEdge && width.toLong() * height <= maxPixels

internal const val MAX_THUMB_BITMAP_DIMENSION = 256
internal const val MAX_CARD_BITMAP_DIMENSION = 1_280
internal const val MAX_LIGHTBOX_BITMAP_EDGE = 8_192
internal const val MAX_LIGHTBOX_BITMAP_PIXELS = 16_777_216L
internal const val MAX_LIGHTBOX_BITMAP_BYTES = 64L * 1024L * 1024L
internal const val LIGHTBOX_MIN_MAX_ZOOM = 4f
private const val LIGHTBOX_MAX_ZOOM = 32f
private const val MAX_BASE64_CHARACTERS = 4L * ((MAX_IMAGE_RESPONSE_BYTES + 2L) / 3L)
