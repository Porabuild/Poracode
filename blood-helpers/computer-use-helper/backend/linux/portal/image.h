#ifndef PORACODE_PORTAL_IMAGE_H
#define PORACODE_PORTAL_IMAGE_H

#include <stdint.h>
#include <stdbool.h>

typedef struct {
    uint8_t *pixels;
    int width, height;
} CuPhoto;

bool cu_load_photo(CuPhoto *, const char *uri, uint64_t token);
#endif
