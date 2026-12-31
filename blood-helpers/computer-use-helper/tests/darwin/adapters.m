// Pure native decisions and offscreen memory buffers only. No UI, input,
// permission prompts, lock, loginwindow probes or display writes.
#import "../../backend/darwin/session.m"
#import "../../backend/darwin/capture.m"
#import "../../backend/darwin/ax_window.m"
#import "../../backend/darwin/locked/consent.m"
#import "../../backend/darwin/locked/brightness.m"
#include "expect.h"

// No event leaves this process, even if a test accidentally selects HID.
static unsigned sent;
static int interrupted;
static void record(pid_t pid, CGEventRef event) {
    EXPECT(pid == 42 || pid == 0);
    EXPECT(CGEventGetType(event) == (sent % 2 == 0 ? kCGEventKeyDown : kCGEventKeyUp));
    ++sent;
}
#define CGEventPost(tap, event) record(0, event)
#define CGEventPostToPid(pid, event) record(pid, event)
#define cu_owner(window) (sent < 2 || interrupted != CU_GONE)
#define cu_screen_locked() (sent >= 2 && interrupted == CU_LOCKED)
#define cu_focused_window(window, title) ((void)(title), sent < 2 || interrupted != CU_FOCUS)
#define cu_frontmost(window) (sent < 2 || interrupted != CU_ACTIVATION_FAILED)
#import "../../backend/darwin/input.m"
#undef cu_frontmost
#undef cu_focused_window
#undef cu_screen_locked
#undef cu_owner
#undef CGEventPostToPid
#undef CGEventPost

extern bool cu_trigger_event(CGEventType, int64_t, int64_t);
extern bool cu_can_relock(void);
extern int32_t pc_cu_guard_random(uint8_t *, size_t);
extern uint64_t pc_cu_frame(void);
extern void pc_cu_frame_drop(uint64_t);

static void image_test(void) {
    uint8_t pixels[24 * 12 * 4];
    for (size_t y = 0; y < 12; ++y) {
        for (size_t x = 0; x < 24; ++x) {
            uint8_t *p = pixels + 4 * (y * 24 + x);
            p[0] = y < 6 ? 16 : 200;
            p[1] = 32;
            p[2] = y < 6 ? 200 : 16;
            p[3] = 255;
        }
    }
    CGDataProviderRef data = CGDataProviderCreateWithData(NULL, pixels, sizeof(pixels), NULL);
    CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
    CGImageRef image =
        CGImageCreate(24, 12, 8, 32, 96, space, kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little,
                      data, NULL, false, kCGRenderingIntentDefault);
    uint64_t handle = pc_cu_frame();
    CuFrame *f = (CuFrame *)(uintptr_t)handle;
    EXPECT(image && draw(f, image));
    EXPECT(f->width == 24 && f->height == 12);
    EXPECT(!memcmp(f->pixels, pixels, sizeof(pixels)));
    pc_cu_frame_drop(handle);
    CGImageRelease(image);
    CGColorSpaceRelease(space);
    CGDataProviderRelease(data);
    EXPECT(mode_scale(2880, 1440) == 2 && mode_scale(0, 10) == 1 && mode_scale(100, 0) == 1);
    EXPECT(mode_scale(8192, 1) == 4 && mode_scale(100, 200) == 1);
    EXPECT(capture_pixels(800, 2.) == 1600 && capture_pixels(600, 2.) == 1200);
    EXPECT(capture_pixels(11, 1.5) == 17 && capture_pixels(0, 1.) == 1);
    EXPECT(capture_pixels(-4, 2.) == 2 && capture_pixels(INT32_MAX, 4.) == UINT32_MAX);
}

static void guard_decisions(void) {
    EXPECT(!same_team());
    // Both SDK calls are read-only preflights. No request prompts are used.
    uint32_t status = pc_cu_probe();
    EXPECT(!(status & 8) && !cu_signed());
    EXPECT(!!(status & 1) == !!AXIsProcessTrusted());
    EXPECT(!!(status & 2) == !!CGPreflightScreenCaptureAccess());
    EXPECT(!!(status & 4) == cu_screen_locked());
    SecRequirementRef requirement = team_requirement(@"ABCDE12345");
    EXPECT(requirement);
    CFRelease(requirement);
    for (NSString *invalid in @[ @"", @"abcde12345", @"ABCDE1234", @"ABCDE123456", @"ABC\"E12345" ])
        EXPECT(!team_requirement(invalid));
    uint8_t a[32], b[32];
    EXPECT(pc_cu_guard_random(a, sizeof(a)) && pc_cu_guard_random(b, sizeof(b)) && memcmp(a, b, 32));
    EXPECT(cu_can_relock()); // Symbol lookup only
    EXPECT(cu_trigger_event(kCGEventLeftMouseDown, CU_TRIGGER_TAG, 0));
    EXPECT(cu_trigger_event(kCGEventLeftMouseUp, CU_TRIGGER_TAG, 0));
    EXPECT(cu_trigger_event(kCGEventKeyDown, CU_TRIGGER_TAG, 36));
    EXPECT(cu_trigger_event(kCGEventKeyUp, CU_TRIGGER_TAG, 36));
    EXPECT(!cu_trigger_event(kCGEventKeyDown, 0, 36) &&
           !cu_trigger_event(kCGEventKeyDown, CU_TRIGGER_TAG, 0));
    EXPECT(!cu_trigger_event(kCGEventRightMouseDown, CU_TRIGGER_TAG, 0));
    EXPECT(!cu_trigger_event(kCGEventMouseMoved, CU_TRIGGER_TAG, 0));
    EXPECT(!occupied(nil) && !occupied(@0) && occupied(@1) && occupied(@(-1)));
    Candidates c = {.secure_count = 1, .secure = (AXUIElementRef)(uintptr_t)1};
    EXPECT(choose(c) == c.secure);
    c.secure_count = 2;
    EXPECT(!choose(c));
    c.identified = (AXUIElementRef)(uintptr_t)2;
    EXPECT(choose(c) == c.identified);
    EXPECT(!unique_user(c));
    c.user_count = 1;
    EXPECT(unique_user(c));
    c.user_count = 2;
    EXPECT(!unique_user(c));
    EXPECT(unambiguous(1, true) && !unambiguous(0, true) && !unambiguous(2, true) && !unambiguous(1, false));
    EXPECT(valid(0.0f) && valid(1.0f) && !valid(-0.2f) && !valid(NAN) && !valid(INFINITY));
    char *levels = cu_brightness_snapshot(false);
    EXPECT(levels && !strcmp(levels, "[]"));
    free(levels);
}

static void event_test(void) {
    // Stamp an in-memory CoreGraphics event. This test never posts it.
    CuGesture g = {.window = {.id = 123, .pid = 42, .frame = {10, 20, 800, 400}}};
    CGEventRef e =
        CGEventCreateMouseEvent(NULL, kCGEventLeftMouseDown, CGPointMake(30, 40), kCGMouseButtonLeft);
    EXPECT(e && stamp(&g, e, (CuPoint){30, 40}, 1));
    EXPECT(CGEventGetIntegerValueField(e, (CGEventField)91) == 123);
    EXPECT(CGEventGetIntegerValueField(e, (CGEventField)92) == 123);
    EXPECT(CGEventGetIntegerValueField(e, (CGEventField)51) == 123);
    EXPECT(CGEventGetIntegerValueField(e, kCGMouseEventClickState) == 1);
    extern CGPoint CGEventGetWindowLocation(CGEventRef);
    CGPoint inside = CGEventGetWindowLocation(e);
    EXPECT(inside.x == 20 && inside.y == 20);
    CFRelease(e);
    CGKeyCode code;
    uint32_t mods = CU_META;
    NSTimeInterval start = NSProcessInfo.processInfo.systemUptime;
    EXPECT(cu_keycode('1', &code, &mods) && (mods & CU_META) && !(mods & CU_SHIFT) && code == 18);
    EXPECT(NSProcessInfo.processInfo.systemUptime - start < 1.5);
    for (const char *p = "azA019+!:"; *p; ++p) {
        mods = 0;
        start = NSProcessInfo.processInfo.systemUptime;
        EXPECT(cu_keycode(*p, &code, &mods));
        EXPECT(NSProcessInfo.processInfo.systemUptime - start < .05);
    }
    mods = 0;
    EXPECT(cu_keycode('A', &code, &mods) && (mods & CU_SHIFT));
    mods = 0;
    EXPECT(cu_keycode(CU_NAMED + 20, &code, &mods) && code == 24 && (mods & CU_SHIFT));
}

static void interrupted_keyboard(void) {
    // The target vanishes between chunks. Release the first key and stop.
    const uint8_t text[] = "12345678901234567890do not send";
    CuGesture g = {.window = {.id = 123, .pid = 42}, .kind = CU_TEXT};
    CuReport out = {0};
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    EXPECT(source);
    for (g.foreground = 0; g.foreground <= 1; ++g.foreground) {
        const int events[] = {CU_GONE, CU_FOCUS, CU_LOCKED, CU_ACTIVATION_FAILED};
        for (size_t j = 0; j < (g.foreground ? 4u : 2u); ++j) {
            sent = 0;
            interrupted = events[j];
            int status = keyboard(&g, @"Editor", source, text, sizeof(text) - 1, NULL, 0, 0, &out);
            EXPECT(sent == 2 && status == (interrupted == CU_ACTIVATION_FAILED ? CU_FOCUS : interrupted));
        }
    }
    CFRelease(source);
}

int main(void) {
    @autoreleasepool {
        guard_decisions();
        image_test();
        event_test();
        interrupted_keyboard();
        puts("signing, entropy, trigger, event metadata and synthetic CG images passed");
    }
    return 0;
}
