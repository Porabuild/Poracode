// One answer from the terminal. A hidden answer is never shown.
enum { ANSWER_CLOSED = -1, ANSWER_STOPPED = -3, ANSWER_LOST = -4, ANSWER_LONG = -5 };
#ifdef _WIN32
#include "win32.h"

int64_t pc_cli_answer(uint8_t *out, size_t size, uint8_t hidden) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    DWORD before, count = 0;
    if (!GetConsoleMode(input, &before)) return ANSWER_LOST;
    DWORD mode = (before | ENABLE_PROCESSED_INPUT | ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT) & ~(DWORD)(hidden ? ENABLE_ECHO_INPUT : 0);
    if (!SetConsoleMode(input, mode)) return ANSWER_LOST;
    wchar_t *line = calloc(LONGEST * 2, sizeof *line);
    int64_t result = ANSWER_LOST;
    if (line && ReadConsoleW(input, line, LONGEST * 2 - 1, &count, NULL)) {
        if (pc_cli_stop_requested()) result = ANSWER_STOPPED;
        else if (!count || line[0] == 26) result = ANSWER_CLOSED;
        else if (line[count - 1] != L'\n') result = ANSWER_LONG;
        else {
            while (count && (line[count - 1] == L'\n' || line[count - 1] == L'\r')) count--;
            result = count ? WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, line, (int)count, (char *)out, (int)size, NULL, NULL) : 0;
            if (count && !result) result = ANSWER_LONG;
        }
    }
    if (line) { SecureZeroMemory(line, LONGEST * 2 * sizeof *line); free(line); }
    // The mark of Ctrl+C can come just after the read ends.
    if (result == ANSWER_CLOSED || result == ANSWER_LOST) { Sleep(50); if (pc_cli_stop_requested()) result = ANSWER_STOPPED; }
    if (!SetConsoleMode(input, before)) return ANSWER_LOST;
    return result;
}

int64_t pc_cli_input(void) { return (int64_t)(intptr_t)GetStdHandle(STD_INPUT_HANDLE); }

static DWORD console_before;
int64_t pc_cli_raw(uint8_t on) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    if (!on) return SetConsoleMode(input, console_before) ? 0 : failed();
    if (!GetConsoleMode(input, &console_before)) return failed();
    return SetConsoleMode(input, ENABLE_VIRTUAL_TERMINAL_INPUT) ? 0 : failed();
}

int64_t pc_cli_keys(uint8_t *out, size_t size, uint32_t wait_ms) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    DWORD mode, count = 0;
    if (GetConsoleMode(input, &mode)) {
        if (WaitForSingleObject(input, wait_ms) != WAIT_OBJECT_0) return pc_cli_stop_requested() ? ANSWER_STOPPED : 0;
        // A window or mouse event is no text, and a read would wait for one.
        INPUT_RECORD event;
        if (!PeekConsoleInputW(input, &event, 1, &count) || !count) return 0;
        if (event.EventType != KEY_EVENT || !event.Event.KeyEvent.bKeyDown) { ReadConsoleInputW(input, &event, 1, &count); return 0; }
        wchar_t keys[256];
        if (!ReadConsoleW(input, keys, size / 4 < 256 ? (DWORD)(size / 4) : 256, &count, NULL)) return ANSWER_LOST;
        return count ? WideCharToMultiByte(CP_UTF8, 0, keys, (int)count, (char *)out, (int)size, NULL, NULL) : 0;
    }
    if (GetFileType(input) == FILE_TYPE_PIPE) {
        if (!PeekNamedPipe(input, NULL, 0, NULL, &count, NULL)) return ANSWER_CLOSED;
        if (!count) { Sleep(wait_ms); return pc_cli_stop_requested() ? ANSWER_STOPPED : 0; }
    }
    if (!ReadFile(input, out, (DWORD)size, &count, NULL)) return GetLastError() == ERROR_BROKEN_PIPE ? ANSWER_CLOSED : ANSWER_LOST;
    return count ? (int64_t)count : ANSWER_CLOSED;
}
#else
#include <errno.h>
#include <poll.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>
#include "posix.h"

static void show(const void *text, size_t size) { if (write(2, text, size) < 0) return; }

// The system cuts a line of its own editing after 1,024 bytes on macOS, and a
// credential can be longer. So this edits the line itself.
static int64_t edit(uint8_t *out, size_t size, uint8_t hidden) {
    size_t have = 0;
    int escape = 0;
    for (;;) {
        if (pc_cli_stop_requested()) return ANSWER_STOPPED;
        struct pollfd wait = {.fd = 0, .events = POLLIN};
        int count = poll(&wait, 1, 100);
        if (count < 0 && errno != EINTR) return ANSWER_LOST;
        if (count <= 0) continue;
        uint8_t c;
        ssize_t got = read(0, &c, 1);
        if (got < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (got < 0) return ANSWER_LOST;
        if (!got || (c == 4 && !have)) return ANSWER_CLOSED;
        if (escape) { escape = escape == 1 ? (c == '[' || c == 'O' ? 2 : 0) : (c >= 0x40 && c <= 0x7e ? 0 : 2); continue; }
        if (c == '\r' || c == '\n') return (int64_t)have;
        if (c == 27) { escape = 1; continue; }
        if (c == 127 || c == 8 || c == 21) {
            while (have) {
                while (have > 1 && (out[have - 1] & 0xc0) == 0x80) have--;
                have--;
                if (!hidden) show("\b \b", 3);
                if (c != 21) break;
            }
            continue;
        }
        if (c < 32 && c != '\t') continue;
        if (have == size) return ANSWER_LONG;
        out[have++] = c;
        if (!hidden) show(&c, 1);
    }
}

int64_t pc_cli_answer(uint8_t *out, size_t size, uint8_t hidden) {
    struct termios before, own;
    if (tcgetattr(0, &before)) return ANSWER_LOST;
    own = before;
    own.c_lflag &= ~(tcflag_t)(ICANON | ECHO | ECHONL);
    own.c_lflag |= ISIG;
    own.c_cc[VMIN] = 1;
    own.c_cc[VTIME] = 0;
    if (tcsetattr(0, TCSANOW, &own)) return ANSWER_LOST;
    struct termios now;
    if (tcgetattr(0, &now) || (now.c_lflag & (ICANON | ECHO))) { tcsetattr(0, TCSANOW, &before); return ANSWER_LOST; }
    int64_t result = edit(out, size, hidden);
    show("\n", 1);
    if (tcsetattr(0, TCSANOW, &before)) return ANSWER_LOST;
    return result;
}

int64_t pc_cli_input(void) { return 0; }

static struct termios terminal_before;
int64_t pc_cli_raw(uint8_t on) {
    struct termios own;
    if (!on) return tcsetattr(0, TCSANOW, &terminal_before) ? -(int64_t)errno : 0;
    if (tcgetattr(0, &terminal_before)) return -(int64_t)errno;
    own = terminal_before;
    cfmakeraw(&own);
    // The output keeps its line ends, because this program writes there too.
    own.c_oflag = terminal_before.c_oflag;
    return tcsetattr(0, TCSANOW, &own) ? -(int64_t)errno : 0;
}

int64_t pc_cli_keys(uint8_t *out, size_t size, uint32_t wait_ms) {
    struct pollfd wait = {.fd = 0, .events = POLLIN};
    int count = poll(&wait, 1, (int)wait_ms);
    if (pc_cli_stop_requested()) return ANSWER_STOPPED;
    if (count <= 0) return count < 0 && errno != EINTR ? ANSWER_LOST : 0;
    ssize_t got = read(0, out, size);
    if (got < 0) return errno == EINTR || errno == EAGAIN ? 0 : ANSWER_LOST;
    return got ? got : ANSWER_CLOSED;
}
#endif
