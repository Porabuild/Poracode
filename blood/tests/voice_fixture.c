// Test-only device in a disposable build. No platform recording imports.
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static FILE *stream;
static int exhausted, buffered, finishing;

uint32_t pc_mic_system_curl(uint8_t *out, size_t cap) {
    (void)out;
    (void)cap;
    return 0;
}

uint32_t pc_mic_access(uint32_t request) {
    (void)request;
    return 1;
}

uint64_t pc_mic_start(const uint8_t *id, size_t n, uint32_t *status, size_t count) {
    if (!status || count != 1 || stream) return 0;
    *status = 9;
    if (n == 6 && !memcmp(id, "denied", n)) {
        *status = 6;
        return 0;
    }
    buffered = n == 5 && !memcmp(id, "drain", n);
    if (n && !buffered) return 0;
    finishing = 0;
    stream = fopen("../speech.raw", "rb");
    exhausted = 0;
    return stream ? 1 : 0;
}

int32_t pc_mic_read(uint64_t handle, uint8_t *out, size_t capacity) {
    if (handle != 1 || !stream || capacity < 4096) return -1;
    if (buffered && !finishing) return 0;
    size_t read = fread(out, 1, 4096, stream);
    if (read) return (int32_t)read;
    if (finishing && feof(stream)) return 0;
    if (ferror(stream) || ++exhausted > 14) return -1;
    memset(out, 0, 4096);
    return 4096;
}

uint32_t pc_mic_finish(uint64_t handle) {
    if (handle != 1 || !stream || finishing) return 0;
    finishing = 1;
    return 1;
}

void pc_mic_close(uint64_t handle) {
    if (handle == 1 && stream) {
        fclose(stream);
        stream = NULL;
    }
}
