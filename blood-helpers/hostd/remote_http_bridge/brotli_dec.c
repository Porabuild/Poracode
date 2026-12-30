// Static Brotli decoder adapter for remote_http_bridge (Content-Encoding: br).
// UPSTREAM(blood/static-msvc-crt): Blood passes -fms-runtime-lib=dll for C objects.
#ifdef _WIN32
#undef _DLL
#endif
#include <stdint.h>
#include <stddef.h>
#include <brotli/decode.h>

int64_t pc_hd_br_open(void) {
    BrotliDecoderState *state = BrotliDecoderCreateInstance(NULL, NULL, NULL);
    return (int64_t)(intptr_t)state;
}

void pc_hd_br_close(int64_t handle) {
    BrotliDecoderState *state = (BrotliDecoderState *)(intptr_t)handle;
    if (state) BrotliDecoderDestroyInstance(state);
}

// Returns bytes written to `out` (>= 0), or -1 on error.
// Writes consumed input count to `*used` and sets `*ended = 1` on SUCCESS.
int64_t pc_hd_br_run(
    int64_t handle,
    const uint8_t *in, size_t in_len,
    uint8_t *out, size_t out_cap,
    int64_t *used, uint8_t *ended
) {
    BrotliDecoderState *state = (BrotliDecoderState *)(intptr_t)handle;
    if (!state || !used || !ended) return -1;
    size_t avail_in = in_len;
    const uint8_t *next_in = in;
    size_t avail_out = out_cap;
    uint8_t *next_out = out;
    BrotliDecoderResult res = BrotliDecoderDecompressStream(
        state, &avail_in, &next_in, &avail_out, &next_out, NULL
    );
    *used = (int64_t)(in_len - avail_in);
    *ended = (res == BROTLI_DECODER_RESULT_SUCCESS) ? 1 : 0;
    if (res == BROTLI_DECODER_RESULT_ERROR) return -1;
    return (int64_t)(out_cap - avail_out);
}
