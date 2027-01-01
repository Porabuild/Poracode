"""Exercise the raw thumbnail CLI with self-contained PNG and JPEG fixtures."""
import struct
import subprocess
import sys
import zlib

PNG = b"\x89PNG\r\n\x1a\n"


def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))


def orientation():
    return b"II" + struct.pack("<HIHHHIHH", 42, 8, 1, 0x112, 3, 1, 6, 0) + bytes(4)


def jpeg():
    # An 8x4 baseline grayscale block with no AC coefficients, rotated 90°.
    def marker(tag, payload):
        return bytes([255, tag]) + struct.pack(">H", len(payload) + 2) + payload

    codes = bytes([1]) + bytes(16)
    return (
        b"\xff\xd8" + marker(0xe1, b"Exif\0\0" + orientation())
        + marker(0xdb, bytes([0]) + bytes([1]) * 64)
        + marker(0xc0, bytes([8, 0, 4, 0, 8, 1, 1, 0x11, 0]))
        + marker(0xc4, bytes([0]) + codes + bytes([0x10]) + codes)
        + marker(0xda, bytes([1, 1, 0, 0, 63, 0]))
        + b"\x3f\xff\xd9"
    )


def png(width, height, rows, extra=b"", depth=8, mode=6, interlaced=0):
    header = struct.pack(">IIBBBBB", width, height, depth, mode, 0, 0, interlaced)
    return PNG + chunk(b"IHDR", header) + extra + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def render(binary, source, *args, error=None):
    child = subprocess.run([binary, "--local-image-thumb-v1", *args], input=source, capture_output=True, timeout=15)
    data = child.stdout
    if error is not None:
        assert child.returncode != 0 and not data and error in child.stderr, (args, child.stderr)
        return
    assert child.returncode == 0 and data.startswith(PNG), (args, child.stderr)
    pos = 8
    compressed = bytearray()
    while pos < len(data):
        size, tag = struct.unpack_from(">I4s", data, pos)
        payload = data[pos+8:pos+8+size]
        assert chunk(tag, payload) == data[pos:pos+12+size]
        if tag == b"IHDR":
            width, height, depth, mode, _, _, _ = struct.unpack(">IIBBBBB", payload)
            assert (depth, mode) == (8, 6)
        elif tag == b"IDAT":
            compressed.extend(payload)
        pos += 12 + size
    assert tag == b"IEND"
    rows = zlib.decompress(compressed)
    stride = 4 * width + 1
    assert len(rows) == stride * height and rows[::stride] == bytes(height)
    return width, height, b"".join(rows[i+1:i+stride] for i in range(0, len(rows), stride))


def main(binary):
    color = bytes([255, 0, 0, 128])
    for w, h, dw, dh in [(1600, 1000, 102, 64), (1000, 1600, 64, 102), (20, 10, 20, 10)]:
        source = png(w, h, (b"\0" + color * w) * h)
        assert render(binary, source, "--px", "64") == (dw, dh, color * (dw * dh))
    palette = chunk(b"PLTE", b"\xff\x00\x00\x00\x00\xff") + chunk(b"tRNS", bytes([128, 255]))
    indexed = png(2, 1, b"\x00\x40", palette + chunk(b"eXIf", orientation()), depth=1, mode=3)
    assert render(binary, indexed, "--px=8") == (1, 2, color + bytes([0, 0, 255, 255]))
    # An Adam7 2x2 image has rows in the first, sixth and seventh passes.
    interlaced = png(2, 2, bytes([0, 1, 0, 2, 1, 3, 1]), mode=0, interlaced=1)
    assert render(binary, interlaced, "--px=2")[2][::4] == bytes([1, 2, 3, 4])
    if sys.platform.startswith("linux"):
        render(binary, jpeg(), "--px=2", error=b"JPEG decoder unavailable")
    else:
        assert render(binary, jpeg(), "--px=2")[:2] == (2, 4)
    for args in [[], ["--px=0"], ["--px=4097"], ["--px=1", "--px=2"], ["--px"]]:
        render(binary, source, *args, error=b"--px")
    for source, msg in [
        (b"", b"empty image"),
        (b"<svg width='10'/>", b"unsupported"),
        (b"GIF89a\x01\x00", b"unsupported"),
        (png(8193, 8193, b""), b"dimensions"),
        (png(1, 1, b"", chunk(b"acTL", struct.pack(">II", 2, 0))), b"animated PNG"),
        (png(1, 1, b"\x05" + color), b"invalid"),
        (png(1, 1, b"\0" + color + b"x"), b"invalid"),
        (indexed[:-1], b"invalid"),
        (indexed[:-1] + b"\0", b"invalid"),
        (bytes(67108865), b"size limit"),
    ]:
        render(binary, source, "--px=4", error=msg)
    print("thumbnail dimensions, alpha, palette, Adam7, EXIF and bounded failures passed")


if __name__ == "__main__":
    main(sys.argv[1])
