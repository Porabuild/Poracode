// Platform-independent policy. All coordinates and OS codes are synthetic.
#include "../keymap.h"
#include "../../backend/linux/portal/coordinates.h"
#include "../../backend/linux/atspi/policy.h"
#include "../../backend/windows/policy.h"
#include "../../capture/resize.h"
#include "expect.h"

static void resize(void) {
    // Padded rows and a centered red pixel make the channel order,
    // point of symmetry and read bounds observable without a display.
    uint8_t source[19][47 * 4 + 8], target[7][15][4];
    memset(source, 0xee, sizeof(source));
    for (int y = 0; y < 19; ++y) {
        for (int x = 0; x < 47; ++x) {
            uint8_t *pixel = source[y] + 4 * x;
            pixel[0] = 15;
            pixel[1] = 123;
            pixel[2] = (x == 23 && y == 9) ? 255 : 0;
            pixel[3] = 255;
        }
    }
    EXPECT(!cu_resize(source[0], 47, 19, 47 * 4 - 1, target[0][0], 15, 7));
    EXPECT(!cu_resize(source[0], 47, 19, sizeof(source[0]), target[0][0], 0, 7));
    EXPECT(cu_resize(source[0], 47, 19, sizeof(source[0]), target[0][0], 15, 7));
    for (int y = 0; y < 7; ++y) {
        for (int x = 0; x < 15; ++x) {
            uint8_t *pixel = target[y][x];
            EXPECT(pixel[0] == 15 && pixel[1] == 123 && pixel[3] == 255);
            EXPECT(pixel[2] == target[6 - y][14 - x][2]);
        }
    }
    EXPECT(target[3][7][2] > 28 && target[3][7][2] < 32);
    EXPECT(cu_resize(source[0], 1, 1, sizeof(source[0]), target[0][0], 15, 7));
    EXPECT(!memcmp(source[0], target[6][14], 4));
}

static void coordinates(void) {
    CuPoint offset;
    CuRect window = {10, 20, 200, 100};
    CuRect area = {15, 25, 190, 90};
    EXPECT(cu_wgc_offset(window, area, 190, 90, &offset));
    EXPECT(offset.x == 5 && offset.y == 5);
    EXPECT(!cu_wgc_offset(window, area, 200, 100, &offset));
    area.x = 9;
    EXPECT(!cu_wgc_offset(window, area, 190, 90, &offset));
    area.x = 30;
    EXPECT(!cu_wgc_offset(window, area, 190, 90, &offset));
    CuRect monitor = {-1920, 0, 1920, 1080};
    double x, y;
    EXPECT(cu_stream_point(monitor, -100, 16.25, &x, &y) && x == 1820 && y == 16.25);
    EXPECT(!cu_stream_point(monitor, 0, 20, &x, &y));
    EXPECT(!cu_stream_point(monitor, -100, 1080, &x, &y));
    EXPECT(cu_evdev(0) == 0x110 && cu_evdev(1) == 0x111 && cu_evdev(2) == 0x112);
}

static void uri(void) {
    char *first = cu_local_path("file:///tmp/one%20two.png");
    char *second = cu_local_path("file://localhost/tmp/a%2Bb");
    EXPECT(first && !strcmp(first, "/tmp/one two.png"));
    EXPECT(second && !strcmp(second, "/tmp/a+b"));
    free(first);
    free(second);
    EXPECT(!cu_local_path("file://remote/tmp/file") && !cu_local_path("file://localhostx/tmp/file"));
    EXPECT(!cu_local_path("https://example.invalid") && !cu_local_path("file:///tmp/path%00trailing"));
    EXPECT(!cu_local_path("file:///tmp/a%") && !cu_local_path("file:///tmp/a%f") &&
           !cu_local_path("file:///tmp/a%XZ"));
}

static void accessibility(void) {
    EXPECT(cu_cacheable_reference(true, true, "/window"));
    EXPECT(!cu_cacheable_reference(false, true, "/window"));
    EXPECT(!cu_cacheable_reference(true, false, "window"));
    EXPECT(!cu_cacheable_reference(true, true, "/org/a11y/atspi/null"));
    EXPECT(cu_window_active(STATE_ACTIVE) && cu_window_active(STATE_FOCUSED));
    EXPECT(cu_window_active(STATE_ACTIVE | STATE_FOCUSED) && !cu_window_active(STATE_ENABLED));
    EXPECT(cu_focus_notes(true) == (CU_SEMANTIC | CU_FOCUS_CHANGED));
    EXPECT(cu_focus_notes(false) == (CU_SEMANTIC | CU_VERIFIED));
    CuWindow app = {.id = -1, .frame = {10, 20, 200, 300}, .pid = 42, .flags = CU_ATSPI};
    CuWindow candidate = app;
    EXPECT(cu_accessible_candidate(&app, &candidate));
    candidate.pid = 14;
    EXPECT(!cu_accessible_candidate(&app, &candidate));
    candidate.pid = app.pid;
    candidate.id = -2;
    EXPECT(!cu_accessible_candidate(&app, &candidate));
    app.flags = 0;
    candidate.frame.x -= 32;
    EXPECT(cu_accessible_candidate(&app, &candidate));
    candidate.frame.x--;
    EXPECT(!cu_accessible_candidate(&app, &candidate));
    app.pid = 0;
    candidate.frame = app.frame;
    EXPECT(!cu_accessible_candidate(&app, &candidate));
}

static void keyboard(void) {
    uint32_t flags = 0;
    EXPECT(cu_ascii_virtual('a', &flags) == 'A' && !flags);
    EXPECT(cu_ascii_virtual('1', &flags) == '1' && !flags);
    EXPECT(cu_ascii_virtual('Z', &flags) == 'Z' && flags == CU_SHIFT);
    EXPECT(!cu_ascii_virtual(0x1f642, &flags));
    EXPECT(cu_uia_actions(CU_INVOKE, (CuRect){0, 0, 1, 1}) == (CU_INVOKE | CU_CLICK));
    EXPECT(cu_uia_actions(CU_INVOKE, (CuRect){0, 0, 0, 8}) == CU_INVOKE);
}

int main(void) {
    symbols();
    resize();
    coordinates();
    uri();
    accessibility();
    keyboard();
    puts("monitor, URI, AT-SPI, WGC alignment, Win32 fallback and UIA bounds passed");
    return 0;
}
