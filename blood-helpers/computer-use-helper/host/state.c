#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

// Assigned once on startup, released only after all request workers join.
static char *directory;
const char *cu_directory(void) {
    return directory;
}

int32_t pc_cu_state(const uint8_t *path, size_t length) {
    if (directory || length > 1024 * 1024 || (length && memchr(path, 0, length))) return 0;
    directory = malloc(length + 1);
    if (!directory) return 0;
    if (length) memcpy(directory, path, length);
    directory[length] = 0;
    return 1;
}

void pc_cu_clear_state(void) {
#ifdef __linux__
    extern void cu_portal_close(void);
    cu_portal_close();
#endif
    free(directory);
    directory = NULL;
}

// No guard resources are created on unsupported platforms. Return an explicit
// unavailable result at the ABI as well as in the wire dispatcher.
#ifndef __APPLE__
int64_t pc_cu_pause_read(uint8_t *data, size_t cap) {
    (void)data;
    (void)cap;
    return -1;
}
int32_t pc_cu_pause_write(const uint8_t *data, size_t n) {
    (void)data;
    (void)n;
    return 0;
}
int32_t pc_cu_guard_run(const uint8_t *title, size_t nt, const uint8_t *subtitle, size_t ns,
                        const uint8_t *brightness, size_t nb) {
    (void)title;
    (void)nt;
    (void)subtitle;
    (void)ns;
    (void)brightness;
    (void)nb;
    return 2;
}
int32_t pc_cu_guard_start(const uint8_t *title, size_t nt, const uint8_t *subtitle, size_t ns, int32_t dim) {
    (void)title;
    (void)nt;
    (void)subtitle;
    (void)ns;
    (void)dim;
    return -1;
}
int32_t pc_cu_guard_event(int32_t ms) {
    (void)ms;
    return 4;
}
int32_t pc_cu_guard_trigger(uint64_t token) {
    (void)token;
    return -1;
}
int32_t pc_cu_guard_stop(int32_t clear) {
    (void)clear;
    return 0;
}
int32_t pc_cu_guard_relock(void) {
    return 0;
}
int32_t pc_cu_guard_random(uint8_t *buf, size_t n) {
    (void)buf;
    (void)n;
    return 0;
}
int32_t pc_cu_guard_reply(const uint8_t *buf, size_t n, uint64_t token) {
    (void)buf;
    (void)n;
    (void)token;
    return 0;
}
void pc_cu_guard_abort(void) {
}
void pc_cu_guard_close(void) {
}
#endif
