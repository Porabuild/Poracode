#ifndef _WIN32
#define _GNU_SOURCE
#endif
#include "tray.h"
uint32_t pc_tray_notice(uint64_t id,const uint8_t *title,size_t n,const uint8_t *body,size_t len) {
    (void)id;(void)title;(void)n;(void)body;(void)len;
    return 0;
}
#if defined(_WIN32)
#include "tray_windows.h"
#elif defined(__linux__)
#include "tray_linux.h"
#endif
