#include "image.h"
#include "coordinates.h"
#include <errno.h>
#include <fcntl.h>
#include <setjmp.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>
#include <jpeglib.h>
#include <png.h>

static bool allocate(CuPhoto *out, uint32_t width, uint32_t height) {
    if (!width || !height || width > 32768 || height > 32768 || (uint64_t)width * height > 67108864)
        return false;
    out->pixels = malloc((size_t)width * height * 4);
    out->width = (int)width;
    out->height = (int)height;
    return out->pixels != NULL;
}

static bool png_photo(CuPhoto *out, FILE *file) {
    png_image image = {.version = PNG_IMAGE_VERSION};
    if (!png_image_begin_read_from_stdio(&image, file)) return false;
    image.format = PNG_FORMAT_BGRA;
    bool ok = allocate(out, image.width, image.height) &&
              png_image_finish_read(&image, NULL, out->pixels, 0, NULL);
    png_image_free(&image);
    return ok;
}

typedef struct {
    struct jpeg_error_mgr error;
    jmp_buf handler;
} JpegError;

static void jpeg_failure(j_common_ptr common) {
    JpegError *error = (JpegError *)common->err;
    longjmp(error->handler, 1);
}

static bool jpeg_photo(CuPhoto *out, FILE *file, uint64_t token) {
    struct jpeg_decompress_struct decoder = {0};
    JpegError error;
    decoder.err = jpeg_std_error(&error.error);
    error.error.error_exit = jpeg_failure;
    if (setjmp(error.handler)) {
        jpeg_destroy_decompress(&decoder);
        return false;
    }
    jpeg_create_decompress(&decoder);
    jpeg_stdio_src(&decoder, file);
    if (jpeg_read_header(&decoder, TRUE) != JPEG_HEADER_OK ||
        !allocate(out, decoder.image_width, decoder.image_height)) {
        jpeg_destroy_decompress(&decoder);
        return false;
    }
    decoder.out_color_space = JCS_EXT_BGRA;
    jpeg_start_decompress(&decoder);
    while (decoder.output_scanline < decoder.output_height) {
        JSAMPROW row = out->pixels + (size_t)decoder.output_scanline * out->width * 4;
        if (pc_cu_cancelled(token) || !jpeg_read_scanlines(&decoder, &row, 1)) {
            jpeg_destroy_decompress(&decoder);
            return false;
        }
    }
    jpeg_finish_decompress(&decoder);
    jpeg_destroy_decompress(&decoder);
    return true;
}

bool cu_load_photo(CuPhoto *out, const char *uri, uint64_t token) {
    char *path = cu_local_path(uri);
    if (!path) return false;
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW);
    free(path);
    if (fd < 0) return false;
    struct stat s;
    if (fstat(fd, &s) || !S_ISREG(s.st_mode) || s.st_uid != getuid() ||
        s.st_size <= 0 || s.st_size > 268435456) {
        close(fd);
        return false;
    }
    FILE *file = fdopen(fd, "rb");
    if (!file) { close(fd); return false; }
    uint8_t signature[8];
    bool ok = false;
    if (fread(signature, 1, sizeof(signature), file) == sizeof(signature)) {
        rewind(file);
        if (!png_sig_cmp(signature, 0, 8)) ok = png_photo(out, file);
        else if (signature[0] == 255 && signature[1] == 216) ok = jpeg_photo(out, file, token);
    }
    fclose(file);
    if (!ok) {
        free(out->pixels);
        *out = (CuPhoto){0};
    }
    return ok;
}
