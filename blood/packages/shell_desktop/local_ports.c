// Local listener metadata only. No outgoing connections or signal on
// refresh. Process names are basenames, never arguments or working paths.
#if defined(__linux__)
#define _GNU_SOURCE 1
#endif
#if defined(__APPLE__)
#define _DARWIN_C_SOURCE 1
#endif
#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <iphlpapi.h>
#else
#include <arpa/inet.h>
#include <errno.h>
#include <signal.h>
#include <unistd.h>
#endif

enum { ROW_MAX = 4096 };
// Fixed size, little-endian on all supported desktop targets.
typedef struct {
    uint32_t pid;
    uint32_t port;
    uint64_t birth;
    uint32_t permitted;
    char address[64];
    char name[300];
} Listener;
_Static_assert(sizeof(Listener) == 384 && offsetof(Listener, address) == 20 &&
               offsetof(Listener, name) == 84, "listener ABI");

typedef struct {
    Listener *rows;
    size_t count;
    uint32_t only_pid;
    int overflow;
} Table;

static int protected_name(const char *text) {
    char lower[300];
    size_t i = 0;
    for (; i < sizeof(lower)-1 && text[i]; i++) {
        unsigned char c = (unsigned char)text[i];
        lower[i] = (char)(c >= 'A' && c <= 'Z' ? c+32 : c);
    }
    lower[i] = 0;
    return !i || !strncmp(lower,"poracode",8) || !strncmp(lower,"lightcode",9);
}

static void record_listener(Table *table, uint32_t pid, uint32_t port, uint64_t birth,
                            int permitted, const char *address, const char *name) {
    if (!port || port > 65535 || !address || !address[0] ||
        (table->only_pid && table->only_pid != pid)) return;
    if (table->count == ROW_MAX) { table->overflow = 1; return; }
    Listener *r = table->rows + table->count++;
    r->pid = pid;
    r->port = port;
    r->birth = birth;
    r->permitted = pid > 4 && birth && permitted && name && !protected_name(name);
    snprintf(r->address, sizeof(r->address), "%s", address);
    if (name) snprintf(r->name, sizeof(r->name), "%s", name);
}

static int listener_present(const Listener *target, int require_permission);
#if defined(_WIN32) && defined(PC_DEVICE_LIBRARY)
#define PC_PORT_API __declspec(dllexport)
#else
#define PC_PORT_API
#endif

#if defined(__APPLE__)
#include "listeners_darwin.h"
#elif defined(_WIN32)
#include "listeners_windows.h"
#else
#include "listeners_linux.h"
#endif

static int compare_listener(const void *left, const void *right) {
    const Listener *a = left, *b = right;
    if (a->port != b->port) return a->port < b->port ? -1 : 1;
    int order = strcmp(a->address,b->address);
    if (order) return order;
    if (a->pid == b->pid) return 0;
    return a->pid < b->pid ? -1 : 1;
}

// A nonzero pid restricts the snapshot to a single process. This also
// allows tests to exercise the production code on just their own listener.
PC_PORT_API int32_t pc_listener_list(uint32_t pid, uint8_t *bytes, size_t cap) {
    if (!bytes || pid > INT_MAX) return -1;
    Table table = { .rows = calloc(ROW_MAX,sizeof(Listener)), .only_pid = pid };
    if (!table.rows) return -1;
    int32_t n = -1;
    if (snapshot_listeners(&table) && !table.overflow) {
        qsort(table.rows,table.count,sizeof(Listener),compare_listener);
        n = 0;
        for (size_t i = 0; i < table.count; ++i) {
            if (i && !compare_listener(table.rows+i,table.rows+i-1)) continue;
            if (cap < sizeof(Listener)) { n = -1; break; }
            memcpy(bytes,table.rows+i,sizeof(Listener));
            bytes += sizeof(Listener);
            cap -= sizeof(Listener);
            ++n;
        }
    }
    free(table.rows);
    return n;
}

// Re-read all four identity fields before acting. A failed scan is never
// proof that a listener disappeared. Return -1 on an inconclusive scan.
static int listener_present(const Listener *target, int require_permission) {
    Table table = { .rows = calloc(ROW_MAX,sizeof(Listener)), .only_pid = target->pid };
    if (!table.rows) return -1;
    int found = -1;
    if (snapshot_listeners(&table) && !table.overflow) {
        found = 0;
        for (size_t i = 0; i < table.count; ++i) {
            Listener *r = &table.rows[i];
            if (r->birth == target->birth && !compare_listener(target,r)) {
                found = !require_permission || r->permitted;
                break;
            }
        }
    }
    free(table.rows);
    return found;
}

PC_PORT_API int32_t pc_listener_close(uint32_t pid, uint64_t birth, uint32_t port,
                          const uint8_t *address, size_t n) {
    Listener target = { .pid = pid, .birth = birth, .port = port };
    if (pid <= 4 || pid > INT_MAX || !birth || !port || port > 65535 ||
        !address || !n || n >= sizeof(target.address) || memchr(address,0,n)) return 0;
    memcpy(target.address, address, n);
    if (listener_present(&target, 1) != 1 || !stop_listener_owner(&target)) return 0;
    // A user process may ignore the request. Never escalate or send again.
    for (unsigned i = 0; i < 3; ++i) {
#if defined(_WIN32)
        Sleep(250);
#else
        usleep(250000);
#endif
        if (listener_present(&target, 0) == 0) return 1;
    }
    return 0;
}
