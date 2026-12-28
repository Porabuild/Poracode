// The keyboard of the user: answers to questions, and the keys for a login
// that runs on the host. A hidden answer is never shown.
enum { ANSWER_CLOSED = -1, ANSWER_STOPPED = -3, ANSWER_LOST = -4, ANSWER_LONG = -5, ANSWER_PENDING = -6 };
#ifdef _WIN32
#include "win32.h"

static DWORD mode_before;
static HANDLE keyboard(void) { return GetStdHandle(STD_INPUT_HANDLE); }
int64_t pc_cli_input(void) { return (int64_t)(intptr_t)keyboard(); }

static int own_mode(int raw) {
    if (!GetConsoleMode(keyboard(), &mode_before)) return 0;
    return SetConsoleMode(keyboard(), ENABLE_VIRTUAL_TERMINAL_INPUT | (raw ? 0 : ENABLE_PROCESSED_INPUT));
}
static int old_mode(void) { return SetConsoleMode(keyboard(), mode_before); }

static int64_t take(uint8_t *out, size_t size, uint32_t wait_ms) {
    HANDLE input = keyboard();
    DWORD mode, count = 0;
    if (GetConsoleMode(input, &mode)) {
        if (WaitForSingleObject(input, wait_ms) != WAIT_OBJECT_0) return 0;
        // Only a pressed key is text. A read would wait after any other event.
        INPUT_RECORD event;
        if (!PeekConsoleInputW(input, &event, 1, &count) || !count) return 0;
        if (event.EventType != KEY_EVENT || !event.Event.KeyEvent.bKeyDown || !event.Event.KeyEvent.uChar.UnicodeChar) {
            ReadConsoleInputW(input, &event, 1, &count);
            return 0;
        }
        // A character outside the basic plane arrives in two parts.
        static wchar_t half;
        wchar_t keys[257];
        DWORD start = half ? 1 : 0;
        keys[0] = half;
        half = 0;
        if (!ReadConsoleW(input, keys + start, size / 4 < 256 ? (DWORD)(size / 4) : 256, &count, NULL)) return ANSWER_LOST;
        count += start;
        if (count && keys[count - 1] >= 0xd800 && keys[count - 1] < 0xdc00) half = keys[--count];
        return count ? WideCharToMultiByte(CP_UTF8, 0, keys, (int)count, (char *)out, (int)size, NULL, NULL) : 0;
    }
    if (GetFileType(input) == FILE_TYPE_PIPE) {
        if (!PeekNamedPipe(input, NULL, 0, NULL, &count, NULL)) return ANSWER_CLOSED;
        if (!count) { Sleep(wait_ms); return 0; }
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

static struct termios mode_before;
int64_t pc_cli_input(void) { return 0; }

static int own_mode(int raw) {
    struct termios own, now;
    if (tcgetattr(0, &mode_before)) return 0;
    own = mode_before;
    if (raw) {
        cfmakeraw(&own);
        // The output keeps its line ends, because this program writes there too.
        own.c_oflag = mode_before.c_oflag;
    } else {
        own.c_lflag &= ~(tcflag_t)(ICANON | ECHO | ECHONL);
        own.c_lflag |= ISIG;
        own.c_cc[VMIN] = 1;
        own.c_cc[VTIME] = 0;
    }
    if (tcsetattr(0, TCSANOW, &own)) return 0;
    if (tcgetattr(0, &now) || (now.c_lflag & (ICANON | ECHO))) { tcsetattr(0, TCSANOW, &mode_before); return 0; }
    return 1;
}
static int old_mode(void) { return !tcsetattr(0, TCSANOW, &mode_before); }

static int64_t take(uint8_t *out, size_t size, uint32_t wait_ms) {
    struct pollfd wait = {.fd = 0, .events = POLLIN};
    int count = poll(&wait, 1, (int)wait_ms);
    if (count <= 0) return count < 0 && errno != EINTR ? ANSWER_LOST : 0;
    ssize_t got = read(0, out, size);
    if (got < 0) return errno == EINTR || errno == EAGAIN ? 0 : ANSWER_LOST;
    return got ? got : ANSWER_CLOSED;
}
#endif

// Keys that came after the end of an answer belong to the next question.
static uint8_t kept[256];
static size_t kept_size;

int64_t pc_cli_raw(uint8_t on) { return (on ? own_mode(1) : old_mode()) ? 0 : -1; }

int64_t pc_cli_keys(uint8_t *out, size_t size, uint32_t wait_ms) {
    if (pc_cli_stop_requested()) return ANSWER_STOPPED;
    if (kept_size && kept_size <= size) {
        size_t count = kept_size;
        memcpy(out, kept, count);
        kept_size = 0;
        return (int64_t)count;
    }
    int64_t count = take(out, size, wait_ms);
    return pc_cli_stop_requested() ? ANSWER_STOPPED : count;
}

// The system cuts a line of its own editing after 1,024 bytes on macOS, and a
// credential can be longer. So this edits the line itself, a few keys at a time.
static struct { size_t have; int escape, hidden, open; } line;

static void show(const void *text, size_t size) { pc_cli_print(2, text, size); }

static int64_t press(uint8_t *out, size_t size, uint8_t c) {
    if (c == 3) return ANSWER_STOPPED;
    if (c == 4 && !line.have) return ANSWER_CLOSED;
    if (line.escape) { line.escape = line.escape == 1 ? (c == '[' || c == 'O' ? 2 : 0) : (c >= 0x40 && c <= 0x7e ? 0 : 2); return ANSWER_PENDING; }
    if (c == '\r' || c == '\n') return (int64_t)line.have;
    if (c == 27) { line.escape = 1; return ANSWER_PENDING; }
    if (c == 127 || c == 8 || c == 21) {
        while (line.have) {
            while (line.have > 1 && (out[line.have - 1] & 0xc0) == 0x80) line.have--;
            line.have--;
            if (!line.hidden) show("\b \b", 3);
            if (c != 21) break;
        }
        return ANSWER_PENDING;
    }
    if (c < 32 && c != '\t') return ANSWER_PENDING;
    if (line.have == size) return ANSWER_LONG;
    out[line.have++] = c;
    if (!line.hidden) show(&c, 1);
    return ANSWER_PENDING;
}

int64_t pc_cli_answer_open(uint8_t hidden) {
    if (line.open || !own_mode(0)) return ANSWER_LOST;
    line.have = 0;
    line.escape = 0;
    line.hidden = hidden;
    line.open = 1;
    return 0;
}

// The size of the answer in `out`, which must stay the same until then, or -6 while it is not complete.
int64_t pc_cli_answer_wait(uint8_t *out, size_t size, uint32_t wait_ms) {
    uint8_t keys[sizeof kept];
    int64_t count = pc_cli_keys(keys, sizeof keys, wait_ms);
    if (count <= 0) return count ? count : ANSWER_PENDING;
    for (int64_t i = 0; i < count; i++) {
        int64_t result = press(out, size, keys[i]);
        if (result == ANSWER_PENDING) continue;
        kept_size = (size_t)(count - i - 1);
        memcpy(kept, keys + i + 1, kept_size);
        // Enter can arrive as two characters.
        if (kept_size && keys[i] == '\r' && kept[0] == '\n') memmove(kept, kept + 1, --kept_size);
        return result;
    }
    return ANSWER_PENDING;
}

int64_t pc_cli_answer_close(void) {
    if (!line.open) return 0;
    line.open = 0;
    show("\n", 1);
    return old_mode() ? 0 : ANSWER_LOST;
}
