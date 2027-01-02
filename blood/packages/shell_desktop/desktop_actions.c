// One shot local launches. No command interpreter, shell expansion, PATH
// lookup, or executable supplied by a host. Empty program means reveal only.
#ifndef _WIN32
#define _GNU_SOURCE
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shlobj.h>
#include <shellapi.h>
#include <wchar.h>

static int native_path(wchar_t *out, const uint8_t *input, size_t n) {
    if (!input || n < 4 || n > 32767 || memchr(input, 0, n) || memchr(input, '"', n)) return 0;
    int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)input, (int)n, out, 32767);
    if (count < 4) return 0;
    out[count] = 0;
    return out[1] == ':' && out[2] == L'\\' && !wcschr(out + 2, ':');
}

static int launch(const wchar_t *exe, const wchar_t *path, int terminal) {
    if (!exe) {
        HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
        if (FAILED(hr)) return 0;
        PIDLIST_ABSOLUTE item = ILCreateFromPathW(path);
        int ok = item && SUCCEEDED(SHOpenFolderAndSelectItems(item, 0, NULL, 0));
        if (item) ILFree(item);
        CoUninitialize();
        return ok;
    }
    wchar_t *cmd = calloc(32768, sizeof(wchar_t));
    if (!cmd) return 0;
    int len = terminal ? swprintf(cmd, 32768, L"\"%ls\"", exe)
                       : swprintf(cmd, 32768, L"\"%ls\" \"%ls\"", exe, path);
    STARTUPINFOW startup = {0};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process = {0};
    int ok = len > 0 && len < 32767 && CreateProcessW(exe, cmd, NULL, NULL, FALSE,
        terminal ? CREATE_NEW_CONSOLE : 0, NULL, terminal ? path : NULL, &startup, &process);
    free(cmd);
    if (ok) { CloseHandle(process.hThread); CloseHandle(process.hProcess); }
    return ok;
}
#else
#ifdef __APPLE__
#include <CoreFoundation/CoreFoundation.h>
#else
#include <libgen.h>
#endif
#include <errno.h>
#include <limits.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#include <spawn.h>
#include <fcntl.h>
#include <stdio.h>
extern char **environ;

static int native_path(char *out, const uint8_t *input, size_t n) {
    if (!input || n < 2 || n > 32767 || *input != '/' || memchr(input, 0, n)) return 0;
    memcpy(out, input, n);
    out[n] = 0;
    return 1;
}

static int spawn_local(char *const args[]) {
    posix_spawn_file_actions_t io;
    if (posix_spawn_file_actions_init(&io)) return 0;
    pid_t pid;
    int ok = !posix_spawn_file_actions_addopen(&io, 0, "/dev/null", O_RDONLY, 0) &&
             !posix_spawn_file_actions_addopen(&io, 1, "/dev/null", O_WRONLY, 0) &&
             !posix_spawn_file_actions_adddup2(&io, 1, 2) &&
             !posix_spawn(&pid, args[0], &io, NULL, args, environ);
    posix_spawn_file_actions_destroy(&io);
    return ok;
}
static int launch(char *exe, char *path, int terminal) {
    char *args[] = {exe, terminal ? NULL : path, NULL, NULL};
    if (!exe) {
#ifdef __APPLE__
        args[0] = "/usr/bin/open";
        args[1] = "-R";
        args[2] = path;
#else
        // Never ask the file manager to execute the selected file.
        args[0] = "/usr/bin/xdg-open";
        args[1] = dirname(path);
#endif
    }
    // This entry point exits immediately and never runs a UI event loop.
    if (terminal && chdir(path) != 0) return 0;
    return spawn_local(args);
}
#endif

uint32_t pc_launch_local(const uint8_t *program, size_t pn, const uint8_t *target, size_t tn, uint32_t terminal) {
#ifdef _WIN32
    typedef wchar_t Char;
#else
    typedef char Char;
#endif
    Char *exe = pn ? calloc(32768, sizeof(Char)) : NULL;
    Char *path = calloc(32768, sizeof(Char));
    int ok = path && native_path(path, target, tn) && (!pn || (exe && native_path(exe, program, pn))) &&
             launch(exe, path, terminal);
    free(exe);
    free(path);
    return ok;
}

// Only the explicit local --open-path action reaches this function. Blood
// validates the normalized absolute path, file type and document extension.
uint32_t pc_open_path(const uint8_t *input, size_t n) {
#ifdef _WIN32
    wchar_t *path = calloc(32768, sizeof *path);
    if (!path) return 0;
    int ok = 0;
    if (native_path(path, input, n)) {
        HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        if (SUCCEEDED(hr) || hr == RPC_E_CHANGED_MODE)
            ok = (INT_PTR)ShellExecuteW(NULL, L"open", path, NULL, NULL, SW_SHOWNORMAL) > 32;
        if (SUCCEEDED(hr)) CoUninitialize();
    }
    free(path);
    return ok;
#else
    char path[32768];
    if (!native_path(path,input,n)) return 0;
#ifdef __APPLE__
    struct stat st;
    if (lstat(path, &st) || !(S_ISDIR(st.st_mode) || S_ISREG(st.st_mode))) return 0;
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, input, (CFIndex)n, S_ISDIR(st.st_mode));
    if (!url) return 0;
    CFBooleanRef package = NULL;
    Boolean known = CFURLCopyResourcePropertyForKey(url, kCFURLIsPackageKey, &package, NULL);
    int plain = known && package == kCFBooleanFalse;
    if (package) CFRelease(package);
    CFRelease(url);
    if (!plain) return 0;
    if (S_ISDIR(st.st_mode)) {
        char *args[] = {"/usr/bin/open", "-a", "/System/Library/CoreServices/Finder.app", path, NULL};
        return spawn_local(args);
    }
    return launch("/usr/bin/open",path,0);
#else
    return launch("/usr/bin/xdg-open",path,0);
#endif
#endif
}

extern uint32_t pc_executable_path(uint8_t *, size_t);

#if !defined(_WIN32) && !defined(__APPLE__)
static int appimage_header(int fd) {
    unsigned char magic[11];
    return pread(fd, magic, sizeof magic, 0) == sizeof magic &&
           !memcmp(magic, "\177ELF", 4) && !memcmp(magic + 8, "AI\002", 3);
}

static int relaunch_appimage_target(const char *exe, char *out) {
    const char *image = getenv("APPIMAGE"), *mount = getenv("APPDIR");
    if (!image || image[0] != '/' || !mount || mount[0] != '/' || !mount[1] ||
        strncmp(exe, mount, strlen(mount)) || exe[strlen(mount)] != '/') return 0;
    if (!realpath(image, out) || strcmp(image, out)) return 0;
    struct stat st;
    if (lstat(out, &st) || !S_ISREG(st.st_mode) || st.st_nlink != 1 || access(out, X_OK)) return 0;
    int fd = open(out, O_NOFOLLOW | O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    int ok = appimage_header(fd);
    close(fd);
    return ok;
}
#endif

// Standalone runtime relaunch, invoked only after launch() has joined all
// workers and released the host owner lease. Never touches armed update state.
uint32_t pc_relaunch_self(void) {
    uint8_t utf8[32768];
    uint32_t n = pc_executable_path(utf8, sizeof(utf8) - 1);
    if (!n || n >= sizeof(utf8)) return 0;
    utf8[n] = 0;
#ifdef _WIN32
    wchar_t *exe = calloc(32768, sizeof(wchar_t));
    wchar_t *cmd = calloc(32768, sizeof(wchar_t));
    int ok = 0;
    if (exe && cmd && native_path(exe, utf8, n)) {
        int len = swprintf(cmd, 32768, L"\"%ls\"", exe);
        STARTUPINFOW startup = {0};
        startup.cb = sizeof(startup);
        PROCESS_INFORMATION process = {0};
        ok = len > 0 && len < 32767 &&
             CreateProcessW(exe, cmd, NULL, NULL, FALSE, CREATE_NEW_PROCESS_GROUP, NULL, NULL, &startup, &process);
        if (ok) { CloseHandle(process.hThread); CloseHandle(process.hProcess); }
    }
    free(exe);
    free(cmd);
    return ok;
#else
    char exe[32768];
    if (!native_path(exe, utf8, n)) return 0;
    posix_spawnattr_t attr;
    if (posix_spawnattr_init(&attr)) return 0;
    posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETPGROUP);
    posix_spawnattr_setpgroup(&attr, 0);
    pid_t pid;
    int ok = 0;
#ifdef __APPLE__
    const char *marker = strstr(exe, ".app/Contents/MacOS/");
    if (marker) {
        size_t app_len = (size_t)(marker - exe) + 4;
        char app_path[32768];
        if (app_len < sizeof(app_path)) {
            memcpy(app_path, exe, app_len);
            app_path[app_len] = 0;
            char *args[] = {"/usr/bin/open", "-n", app_path, NULL};
            ok = posix_spawn(&pid, args[0], NULL, &attr, args, environ) == 0;
            if (ok) {
                int status;
                pid_t waited;
                do { waited = waitpid(pid, &status, 0); } while (waited < 0 && errno == EINTR);
                ok = waited == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0;
            }
        }
    } else {
        char *args[] = {exe, NULL};
        ok = posix_spawn(&pid, args[0], NULL, &attr, args, environ) == 0;
    }
#else
    char image_path[PATH_MAX];
    char *target = relaunch_appimage_target(exe, image_path) ? image_path : exe;
    char *args[] = {target, NULL};
    ok = posix_spawn(&pid, args[0], NULL, &attr, args, environ) == 0;
#endif
    posix_spawnattr_destroy(&attr);
    return ok;
#endif
}
