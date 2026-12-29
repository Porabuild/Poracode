#include "../../backend/windows/automation_policy.h"
#include "expect.h"

static void focus(void) {
    struct Options {
        int value = 1;
        int status = 0;
        int put_AutoSetFocus(int flag) {
            value = flag;
            return status;
        }
    } options;
    EXPECT(cu_keep_focus(&options) && !options.value);
    options.status = -1;
    EXPECT(!cu_keep_focus(&options) && !cu_keep_focus<Options>(nullptr));
}

static void chromium(void) {
    unsigned reads = 0;
    auto name = [&reads](int handle) {
        ++reads;
        return std::wstring(handle == 2 ? L"Chrome_WidgetWin_1" : L"Edit");
    };
    auto parent = [](int h) { return h - 1; };
    EXPECT(cu_chromium_chain(2, 2, name, parent));
    EXPECT(cu_chromium_chain(5, 2, name, parent));
    EXPECT(!cu_chromium_chain(5, 3, name, parent));
    reads = 0;
    EXPECT(!cu_chromium_chain(5, 2, name, [](int h) { return h; }) && reads == 1);
    reads = 0;
    EXPECT(!cu_chromium_chain(40, 2, name, parent) && reads == 32);
}

static void catalog(void) {
    // Simulate a writer blocked at each buffer boundary. The last row is
    // produced on exit, after the last in-loop read.
    std::string bytes;
    const std::string chunk(16384, 'x');
    std::string pipe = chunk;
    int waits = 0, polls = 0;
    auto running = [&] { return ++polls <= 80; };
    auto drain = [&] {
        bytes.append(pipe);
        pipe.clear();
        return true;
    };
    auto wait = [&] {
        EXPECT(pipe.empty());
        bool done = ++waits == 64;
        pipe = done ? "last" : chunk;
        return done;
    };
    auto success = [] { return true; };
    EXPECT(cu_collect_catalog(running, drain, wait, success));
    EXPECT(bytes.size() == 1048580 && bytes.substr(1048576) == "last");
    EXPECT(!cu_collect_catalog([] { return false; }, drain, wait, success));
    EXPECT(!cu_collect_catalog(running, [] { return false; }, wait, success));
    EXPECT(!cu_collect_catalog(running, drain, success, [] { return false; }));
    EXPECT(waits == 64);
}

int main() {
    focus();
    chromium();
    catalog();
    puts("UIA focus, Chromium parent traversal, bounded catalog draining passed");
    return 0;
}
