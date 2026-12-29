#include "../../capture/resize.h"
#include <stdio.h>
#include <setjmp.h>
#include <jpeglib.h>
#include <png.h>

typedef struct {
    struct jpeg_error_mgr error;
    jmp_buf handler;
    unsigned char *data;
    unsigned long count;
} Jpeg;

static void jpeg_abort_encode(j_common_ptr common) {
    Jpeg *state = (Jpeg *)common->err;
    longjmp(state->handler, 1);
}

static bool encode_jpeg(CuFrame *f, uint8_t *pixels, int width, int height, int quality) {
    struct jpeg_compress_struct encoder = {0};
    Jpeg *state = calloc(1, sizeof(*state));
    if (!state) return false;
    encoder.err = jpeg_std_error(&state->error);
    state->error.error_exit = jpeg_abort_encode;
    if (setjmp(state->handler)) {
        jpeg_destroy_compress(&encoder);
        free(state->data);
        free(state);
        return false;
    }
    jpeg_create_compress(&encoder);
    jpeg_mem_dest(&encoder, &state->data, &state->count);
    encoder.image_width = width;
    encoder.image_height = height;
    encoder.input_components = 4;
    encoder.in_color_space = JCS_EXT_BGRX;
    jpeg_set_defaults(&encoder);
    encoder.comp_info[0].h_samp_factor = encoder.comp_info[0].v_samp_factor = 1;
    jpeg_set_quality(&encoder, quality, TRUE);
    jpeg_start_compress(&encoder, TRUE);
    while (encoder.next_scanline < encoder.image_height) {
        JSAMPROW row = pixels + (size_t)encoder.next_scanline * width * 4;
        jpeg_write_scanlines(&encoder, &row, 1);
    }
    jpeg_finish_compress(&encoder);
    jpeg_destroy_compress(&encoder);
    f->owner = state->data;
    f->encoded = state->data;
    f->encoded_bytes = state->count;
    f->release_encoded = free;
    free(state);
    return true;
}

typedef struct {
    uint8_t *data;
    size_t len, cap;
} Png;

static void append(png_structp writer, png_bytep bytes, png_size_t n) {
    Png *out = png_get_io_ptr(writer);
    if (n > 67108864 - out->len) png_error(writer, "image too large");
    if (out->len + n > out->cap) {
        size_t next = 2 * out->cap + n + 4096;
        if (next > 67108864) next = 67108864;
        void *ptr = realloc(out->data, next);
        if (!ptr) png_error(writer, "allocation failed");
        out->data = ptr;
        out->cap = next;
    }
    memcpy(out->data + out->len, bytes, n);
    out->len += n;
}

static bool encode_png(CuFrame *f, uint8_t *pixels, int w, int h) {
    png_structp writer = png_create_write_struct(PNG_LIBPNG_VER_STRING, NULL, NULL, NULL);
    if (!writer) return false;
    png_infop info = png_create_info_struct(writer);
    Png *out = calloc(1, sizeof(*out));
    if (!info || !out || setjmp(png_jmpbuf(writer))) {
        if (out) free(out->data);
        free(out);
        png_destroy_write_struct(&writer, &info);
        return false;
    }
    png_set_write_fn(writer, out, append, NULL);
    png_set_IHDR(writer, info, w, h, 8, PNG_COLOR_TYPE_RGB, PNG_INTERLACE_NONE, PNG_COMPRESSION_TYPE_DEFAULT,
                 PNG_FILTER_TYPE_DEFAULT);
    png_set_compression_level(writer, 2);
    png_write_info(writer, info);
    png_set_bgr(writer);
    png_set_filler(writer, 0, PNG_FILLER_AFTER);
    for (int j = 0; j < h; ++j) png_write_row(writer, pixels + (size_t)j * w * 4);
    png_write_end(writer, NULL);
    png_destroy_write_struct(&writer, &info);
    f->owner = out->data;
    f->encoded = out->data;
    f->encoded_bytes = out->len;
    f->release_encoded = free;
    free(out);
    return true;
}

bool cu_encode(CuFrame *f, int32_t w, int32_t h, bool png, int32_t quality) {
    uint8_t *pixels = f->pixels;
    if (f->width != w || f->height != h) {
        if (!cu_resize(pixels, f->width, f->height, (size_t)f->width * 4, f->scratch, w, h)) return false;
        pixels = f->scratch;
    }
    return png ? encode_png(f, pixels, w, h) : encode_jpeg(f, pixels, w, h, quality);
}
