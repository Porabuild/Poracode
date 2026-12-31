#include <stdint.h>
#ifdef __APPLE__
#include <stdlib.h>
#include <sys/utsname.h>
#endif

int32_t pc_hello_supported(void) {
#if defined(__APPLE__)
    // UPSTREAM(blood/macos-deployment-floor): 0.0.28 emits minos 15.0 (Darwin 24) by default.
    struct utsname name;
    if (uname(&name) != 0) return 0;
    char *tail;
    unsigned long darwin = strtoul(name.release, &tail, 10);
    return (*tail == '.' || *tail == '\0') && darwin >= 24;
#elif defined(__linux__) || (defined(_WIN32) && (defined(_M_X64) || defined(__x86_64__)))
    return 1;
#else
    return 0;
#endif
}
