// UPSTREAM(blood/macos-sync-imports): the runtime of Blood waits with functions
// that macOS has only since 14.4. This program must start on macOS 13, so it
// brings the same four along, on the call below them that every version has.
#include <errno.h>
#include <stddef.h>
#include <stdint.h>

enum { WAIT_32 = 1, WAIT_64 = 5, WAKE_ALL = 0x100, NO_ERRNO = 0x1000000 };
extern int __ulock_wait(uint32_t operation, void *address, uint64_t value, uint32_t timeout_us);
extern int __ulock_wake(uint32_t operation, void *address, uint64_t value);

static uint32_t width(size_t size) { return size == 8 ? WAIT_64 : WAIT_32; }
static int answer(int code) {
    if (code >= 0) return code;
    errno = -code;
    return -1;
}

int os_sync_wait_on_address(void *address, uint64_t value, size_t size, uint32_t flags) {
    if (flags || (size != 4 && size != 8)) { errno = EINVAL; return -1; }
    return answer(__ulock_wait(width(size) | NO_ERRNO, address, value, 0));
}

int os_sync_wait_on_address_with_timeout(void *address, uint64_t value, size_t size, uint32_t flags, uint32_t clock, uint64_t timeout_ns) {
    (void)clock;
    if (flags || (size != 4 && size != 8) || !timeout_ns) { errno = EINVAL; return -1; }
    // Zero would wait forever. A longer wait than fits ends early, like an interrupted one.
    uint64_t us = (timeout_ns + 999) / 1000;
    int cut = us > UINT32_MAX;
    int code = answer(__ulock_wait(width(size) | NO_ERRNO, address, value, cut ? UINT32_MAX : (uint32_t)us));
    if (code < 0 && cut && errno == ETIMEDOUT) errno = EINTR;
    return code;
}

int os_sync_wake_by_address_any(void *address, size_t size, uint32_t flags) {
    if (flags || (size != 4 && size != 8)) { errno = EINVAL; return -1; }
    return answer(__ulock_wake(width(size) | NO_ERRNO, address, 0));
}

int os_sync_wake_by_address_all(void *address, size_t size, uint32_t flags) {
    if (flags || (size != 4 && size != 8)) { errno = EINVAL; return -1; }
    return answer(__ulock_wake(width(size) | WAKE_ALL | NO_ERRNO, address, 0));
}
