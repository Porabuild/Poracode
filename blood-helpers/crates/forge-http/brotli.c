// Apple ships a Brotli decoder in libcompression even when system libcurl
// was built without Brotli support. Bound the inflated size as we stream.
#include <compression.h>
#include <stdint.h>
#include <stdlib.h>

int pc_forge_apple_brotli(uint8_t **bytes, size_t *length, size_t maximum) {
    const uint8_t *data = *bytes;
    size_t size = *length;
    if (!size || !maximum || maximum > 50u * 1024u * 1024u) return 0;
    compression_stream stream;
    if (compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, COMPRESSION_BROTLI) != COMPRESSION_STATUS_OK) return 0;
    stream.src_ptr = data;
    stream.src_size = size;
    size_t capacity = 65536, total = 0;
    uint8_t *out = malloc(capacity);
    while (out) {
        if (total == capacity) {
            if (capacity > maximum) break;
            capacity *= 2;
            if (capacity > maximum + 1) capacity = maximum + 1;
            uint8_t *next = realloc(out, capacity);
            if (!next) break;
            out = next;
        }
        stream.dst_ptr = out + total;
        stream.dst_size = capacity - total;
        size_t before = stream.src_size;
        compression_status status = compression_stream_process(&stream, COMPRESSION_STREAM_FINALIZE);
        size_t count = capacity - stream.dst_size;
        if (count > maximum || status == COMPRESSION_STATUS_ERROR) break;
        if (status == COMPRESSION_STATUS_END) {
            compression_stream_destroy(&stream);
            free(*bytes);
            *bytes = out;
            *length = count;
            return 1;
        }
        if (count == total && stream.src_size == before) break;
        total = count;
    }
    compression_stream_destroy(&stream);
    free(out);
    return 0;
}
