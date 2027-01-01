#if !defined(_WIN32) && !defined(__APPLE__) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
// Hand a validated link from a user gesture to the OS URL handler. Never
// build a shell command, open a local file or interpret an arbitrary scheme.
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#elif defined(__APPLE__)
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
#include <objc/message.h>
#include <objc/runtime.h>
#else
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
#endif

enum { AUTH_LINK_MAX = 16384 };

static int ascii_prefix(const uint8_t *input, size_t count, const char *prefix) {
    for (size_t i = 0; prefix[i]; ++i) {
        if (i >= count) return 0;
        uint8_t c = input[i];
        if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
        if (c != (uint8_t)prefix[i]) return 0;
    }
    return 1;
}

static int ascii_alnum(uint8_t c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
}

static int safe_link_bytes(const uint8_t *input, size_t count) {
    if (!input || !count || count > AUTH_LINK_MAX) return 0;
    for (size_t i = 0; i < count; ++i) {
        uint8_t c = input[i];
        if (c <= 32 || c == 127 || c == '\\' || c == '"' || c == '<' || c == '>') return 0;
        if (c == '%' && (ascii_prefix(input+i,count-i,"%00") ||
                         ascii_prefix(input+i,count-i,"%0d") ||
                         ascii_prefix(input+i,count-i,"%0a"))) return 0;
    }
    return 1;
}

// OAuth and authenticated forwards permit HTTP only at literal loopback.
// General external navigation must also pass the stricter scheme gate below.
static int web_allowed(const uint8_t *input, size_t count, int general) {
    if (!safe_link_bytes(input, count)) return 0;
    int tls = ascii_prefix(input, count, "https://");
    if (!tls && !ascii_prefix(input, count, "http://")) return 0;
    size_t start = tls ? 8 : 7, end = start;
    while (end < count && input[end] != '/' && input[end] != '?' && input[end] != '#') ++end;
    if (start == end) return 0;
    size_t at = start;
    if (input[at] == '[') {
        ++at;
        while (at < end && input[at] != ']') {
            uint8_t c = input[at++];
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') ||
                  (c >= 'A' && c <= 'F') || c == ':' || c == '.')) return 0;
        }
        if (at == end || at - start < 3) return 0;
        ++at;
    } else {
        while (at < end && input[at] != ':') {
            uint8_t c = input[at++];
            if (!ascii_alnum(c) && c != '.' && c != '-') return 0;
        }
        if (at == start || !ascii_alnum(input[start]) || !ascii_alnum(input[at-1])) return 0;
    }
    if (!general && !tls && !((at-start == 9 && (ascii_prefix(input+start,9,"localhost") ||
                                      ascii_prefix(input+start,9,"127.0.0.1"))) ||
                  (at-start == 5 && ascii_prefix(input+start,5,"[::1]")))) return 0;
    if (at == end) return 1;
    if (input[at++] != ':' || at == end || end-at > 5) return 0;
    unsigned port = 0;
    for (; at < end; ++at) {
        if (input[at] < '0' || input[at] > '9') return 0;
        port = 10*port + input[at]-'0';
    }
    return port > 0 && port <= 65535;
}

static int mail_allowed(const uint8_t *input, size_t count) {
    if (count > 2048 || !safe_link_bytes(input,count) || !ascii_prefix(input,count,"mailto:")) return 0;
    size_t at = 0, i = 7;
    for (; i < count && input[i] != '?'; ++i) {
        uint8_t c = input[i];
        if (c == '@' && !at && i > 7) at = i;
        else if (!ascii_alnum(c) && c != '.' && c != '-' && (at || (c != '_' && c != '+'))) return 0;
    }
    if (!at || i <= at+1 || !ascii_alnum(input[at+1]) || !ascii_alnum(input[i-1])) return 0;
    // Allow display text, never arbitrary mailer headers or attachments.
    while (i < count) {
        ++i;
        if (!ascii_prefix(input+i,count-i,"subject=") && !ascii_prefix(input+i,count-i,"body=")) return 0;
        while (i < count && input[i] != '&') {
            if (input[i] == '#' || input[i] == ';') return 0;
            ++i;
        }
    }
    return 1;
}

static uint32_t open_link(const uint8_t *input, size_t count) {
    if (!safe_link_bytes(input,count)) return 0;
    char link[AUTH_LINK_MAX + 1];
    memcpy(link, input, count);
    link[count] = 0;
#if defined(_WIN32)
    wchar_t uri[AUTH_LINK_MAX + 1];
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, link, -1, uri, AUTH_LINK_MAX + 1)) return 0;
    return (INT_PTR)ShellExecuteW(GetActiveWindow(), L"open", uri, NULL, NULL, SW_SHOWNORMAL) > 32;
#elif defined(__APPLE__)
    id string = ((id (*)(id, SEL, const char *))objc_msgSend)(
        (id)objc_getClass("NSString"), sel_registerName("stringWithUTF8String:"), link);
    if (!string) return 0;
    id url = ((id (*)(id, SEL, id))objc_msgSend)(
        (id)objc_getClass("NSURL"), sel_registerName("URLWithString:"), string);
    if (!url) return 0;
    id workspace = ((id (*)(id, SEL))objc_msgSend)(
        (id)objc_getClass("NSWorkspace"), sel_registerName("sharedWorkspace"));
    return ((BOOL (*)(id, SEL, id))objc_msgSend)(workspace, sel_registerName("openURL:"), url) != 0;
#else
    void *lib = dlopen("libgio-2.0.so.0", RTLD_LOCAL | RTLD_LAZY);
    if (!lib) return 0;
    int (*launch)(const char *, void *, void **) =
        (int (*)(const char *, void *, void **))dlsym(lib, "g_app_info_launch_default_for_uri");
    int opened = launch && launch(link, NULL, NULL);
    dlclose(lib);
    return opened != 0;
#endif
}

// Listener addresses come from the local kernel. Accept only the
// numeric HTTP origin produced by the device worker, without a path.
uint32_t pc_open_listener(const uint8_t *input, size_t count) {
    if (!input || count < 10 || count > 96 || !ascii_prefix(input,count,"http://")) return 0;
    size_t i = 7;
    int bracket = input[i] == '[';
    if (bracket) ++i;
    size_t start = i;
    for (; i < count; ++i) {
        uint8_t c = input[i];
        if (bracket ? c == ']' : c == ':') break;
        if ((c >= '0' && c <= '9') || c == '.') continue;
        if (bracket && ((c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F') || c == ':')) continue;
        return 0;
    }
    if (i == start || i >= count) return 0;
    if (bracket) ++i;
    if (i >= count || input[i++]!=':' || count-i > 5) return 0;
    unsigned port = 0;
    for (; i < count; ++i) {
        if (input[i] < '0' || input[i] > '9') return 0;
        port = port*10 + input[i]-'0';
    }
    return port > 0 && port <= 65535 ? open_link(input,count) : 0;
}

uint32_t pc_open_web(const uint8_t *input, size_t count) {
    return count <= 2048 && web_allowed(input,count,1) && open_link(input,count);
}

uint32_t pc_open_https(const uint8_t *input, size_t count) {
    if (count > 2048 || !web_allowed(input,count,0) || !ascii_prefix(input,count,"https://")) return 0;
    return open_link(input, count);
}

uint32_t pc_open_mail(const uint8_t *input, size_t count) {
    return mail_allowed(input,count) ? open_link(input,count) : 0;
}

uint32_t pc_open_authorization(const uint8_t *input, size_t count) {
    return web_allowed(input, count,0) ? open_link(input, count) : 0;
}

// Fixed platform intents only. Never accept a URI or settings category
// from a host reply, transcript, or other application data.
uint32_t pc_open_mic_settings(void) {
#if defined(__APPLE__)
    static const char uri[] = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";
    return open_link((const uint8_t *)uri, sizeof(uri) - 1);
#elif defined(_WIN32)
    static const char uri[] = "ms-settings:privacy-microphone";
    return open_link((const uint8_t *)uri, sizeof(uri) - 1);
#else
    return 0;
#endif
}

uint32_t pc_target_arch(uint8_t *out, size_t cap) {
#if defined(__aarch64__) || defined(_M_ARM64)
    static const char arch[] = "arm64";
#elif defined(__x86_64__) || defined(_M_X64)
    static const char arch[] = "x64";
#else
    static const char arch[] = "unknown";
#endif
    size_t len = sizeof(arch) - 1;
    if (!out || cap < len) return 0;
    memcpy(out, arch, len);
    return (uint32_t)len;
}

typedef struct {
#if defined(_WIN32)
    HANDLE stop;
#else
    int stop[2];
#endif
} PcStdinGate;

uint64_t pc_stdin_gate_open(void) {
    PcStdinGate *gate = (PcStdinGate *)calloc(1, sizeof(*gate));
    if (!gate) return 0;
#if defined(_WIN32)
    gate->stop = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!gate->stop) {
        free(gate);
        return 0;
    }
#else
    gate->stop[0] = -1;
    gate->stop[1] = -1;
    if (pipe(gate->stop) != 0) {
        free(gate);
        return 0;
    }
    for (int i = 0; i < 2; ++i) {
        if (fcntl(gate->stop[i], F_SETFD, FD_CLOEXEC) < 0 ||
            fcntl(gate->stop[i], F_SETFL, O_NONBLOCK) < 0) {
            close(gate->stop[0]);
            close(gate->stop[1]);
            free(gate);
            return 0;
        }
    }
#endif
    return (uint64_t)(uintptr_t)gate;
}

void pc_stdin_gate_signal(uint64_t handle) {
    PcStdinGate *gate = (PcStdinGate *)(uintptr_t)handle;
    if (!gate) return;
#if defined(_WIN32)
    if (gate->stop) SetEvent(gate->stop);
#else
    if (gate->stop[1] >= 0) {
        uint8_t byte = 1;
        while (write(gate->stop[1], &byte, 1) == -1 && errno == EINTR) {}
    }
#endif
}

// 0 = stop requested, 1 = stdin readable or EOF ready, 2 = EOF detected directly.
uint32_t pc_stdin_gate_wait(uint64_t handle) {
    PcStdinGate *gate = (PcStdinGate *)(uintptr_t)handle;
    if (!gate) return 0;
#if defined(_WIN32)
    HANDLE in_handle = GetStdHandle(STD_INPUT_HANDLE);
    if (!in_handle || in_handle == INVALID_HANDLE_VALUE) return 2;
    DWORD file_type = GetFileType(in_handle);
    if (file_type == FILE_TYPE_PIPE) {
        for (;;) {
            if (WaitForSingleObject(gate->stop, 0) == WAIT_OBJECT_0) return 0;
            DWORD avail = 0;
            if (PeekNamedPipe(in_handle, NULL, 0, NULL, &avail, NULL)) {
                if (avail > 0) return 1;
            } else {
                DWORD err = GetLastError();
                if (err == ERROR_BROKEN_PIPE || err == ERROR_HANDLE_EOF ||
                    err == ERROR_INVALID_HANDLE) {
                    return 2;
                }
                return 1;
            }
            if (WaitForSingleObject(gate->stop, 50) == WAIT_OBJECT_0) return 0;
        }
    }
    if (file_type == FILE_TYPE_CHAR) {
        HANDLE handles[2] = { gate->stop, in_handle };
        DWORD wait_rc = WaitForMultipleObjects(2, handles, FALSE, INFINITE);
        if (wait_rc == WAIT_OBJECT_0) return 0;
        if (wait_rc == WAIT_OBJECT_0 + 1) return 1;
        return 2;
    }
    if (file_type == FILE_TYPE_DISK) {
        if (WaitForSingleObject(gate->stop, 0) == WAIT_OBJECT_0) return 0;
        return 1;
    }
    return 2;
#else
    struct pollfd fds[2];
    fds[0].fd = STDIN_FILENO;
    fds[0].events = POLLIN;
    fds[0].revents = 0;
    fds[1].fd = gate->stop[0];
    fds[1].events = POLLIN;
    fds[1].revents = 0;
    int rc;
    do {
        rc = poll(fds, 2, -1);
    } while (rc < 0 && errno == EINTR);
    if (rc <= 0) return 0;
    if (fds[1].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) return 0;
    if (fds[0].revents & POLLNVAL) return 2;
    return 1;
#endif
}

void pc_stdin_gate_free(uint64_t handle) {
    PcStdinGate *gate = (PcStdinGate *)(uintptr_t)handle;
    if (!gate) return;
#if defined(_WIN32)
    if (gate->stop) CloseHandle(gate->stop);
#else
    if (gate->stop[0] >= 0) close(gate->stop[0]);
    if (gate->stop[1] >= 0) close(gate->stop[1]);
#endif
    free(gate);
}

// Bound even a partial bootstrap while another process retains the writer.
// After admission transport_native.Watch waits directly on the parent PID.
uint32_t pc_bootstrap_wait(uint32_t parent, uint32_t timeout) {
    if (!parent || !timeout || timeout > 5000) return 0;
#if defined(_WIN32)
    HANDLE owner = OpenProcess(SYNCHRONIZE, FALSE, parent);
    if (!owner) return 0;
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    ULONGLONG deadline = GetTickCount64() + timeout;
    uint32_t ready = 0;
    while (WaitForSingleObject(owner, 0) == WAIT_TIMEOUT && GetTickCount64() < deadline) {
        if (GetFileType(input) == FILE_TYPE_DISK) {
            ready = 1;
            break;
        }
        DWORD available = 0;
        if (!PeekNamedPipe(input, NULL, 0, NULL, &available, NULL)) {
            DWORD error = GetLastError();
            ready = error == ERROR_BROKEN_PIPE || error == ERROR_HANDLE_EOF;
            break;
        }
        if (available > 0) {
            ready = 1;
            break;
        }
        if (WaitForSingleObject(owner, 20) != WAIT_TIMEOUT) break;
    }
    CloseHandle(owner);
    return ready;
#else
    struct pollfd input = {STDIN_FILENO, POLLIN, 0};
    while ((uint32_t)getppid() == parent && timeout) {
        int slice = timeout < 250 ? (int)timeout : 250;
        int result = poll(&input, 1, slice);
        // A final record may end at EOF without a newline. Let read_in
        // distinguish that case from an empty pipe or an I/O failure.
        if (result > 0) return (uint32_t)getppid() == parent &&
                               (input.revents & (POLLIN | POLLHUP | POLLERR)) != 0;
        if (result < 0 && errno != EINTR) break;
        timeout -= slice;
    }
    return 0;
#endif
}

uint32_t pc_drop_attach_url(void) {
#ifdef _WIN32
    return SetEnvironmentVariableW(L"PORACODE_ATTACH_URL", NULL) != 0;
#else
    return unsetenv("PORACODE_ATTACH_URL") == 0;
#endif
}

void pc_orphan_exit(void) {
    _Exit(1);
}
