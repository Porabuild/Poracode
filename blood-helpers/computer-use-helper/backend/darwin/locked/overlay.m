#import <AppKit/AppKit.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#include "guard.h"
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <unistd.h>

static atomic_bool relocking, ending;
static CFMachPortRef tap;
static char *restore;

static void interrupt(const char *event) {
    if (atomic_exchange(&relocking, true)) return;
    if (event) (void)write(STDOUT_FILENO, event, strlen(event));
}

static void display_changed(CGDirectDisplayID display, CGDisplayChangeSummaryFlags flags, void *ctx) {
    (void)display;
    (void)flags;
    (void)ctx;
    interrupt("display_changed\n");
}

bool cu_trigger_event(CGEventType kind, int64_t tag, int64_t code) {
    if (tag != CU_TRIGGER_TAG) return false;
    return kind == kCGEventLeftMouseDown || kind == kCGEventLeftMouseUp ||
           ((kind == kCGEventKeyDown || kind == kCGEventKeyUp) && code == 36);
}

static CGEventRef gate(CGEventTapProxy proxy, CGEventType kind, CGEventRef event, void *arg) {
    (void)proxy;
    (void)arg;
    if (kind == kCGEventTapDisabledByTimeout || kind == kCGEventTapDisabledByUserInput) {
        CGEventTapEnable(tap, true);
        if (!CGEventTapIsEnabled(tap)) interrupt("local_input\n");
        return event;
    }
    if (!atomic_load(&relocking) &&
        cu_trigger_event(kind, CGEventGetIntegerValueField(event, kCGEventSourceUserData),
                         CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode)))
        return event;
    if (kind != kCGEventMouseMoved || CGEventGetIntegerValueField(event, kCGMouseEventDeltaX) ||
        CGEventGetIntegerValueField(event, kCGMouseEventDeltaY))
        interrupt("local_input\n");
    return NULL;
}

static void *lifetime(void *unused) {
    (void)unused;
    char data[64];
    for (;;) {
        ssize_t n = read(STDIN_FILENO, data, sizeof(data));
        if (n > 0 || (n < 0 && errno == EINTR)) continue;
        atomic_store(&ending, true);
        interrupt(NULL);
        return NULL;
    }
}

// This worker never waits for the AppKit run loop, stdout or a brightness
// operation before requesting relock. A failed relock keeps retrying covered.
static void *protect(void *unused) {
    (void)unused;
    for (;;) {
        if (atomic_load(&relocking)) {
            @autoreleasepool {
                if (!cu_screen_locked())
                    (void)pc_cu_guard_relock();
                else if (atomic_load(&ending)) {
                    cu_brightness(restore, false);
                    _Exit(0);
                }
            }
        }
        usleep(50000);
    }
}

static NSTextField *label(NSString *text, NSFont *font, NSRect bounds) {
    NSTextField *field = [NSTextField labelWithString:text];
    field.font = font;
    field.textColor = NSColor.whiteColor;
    field.alignment = NSTextAlignmentCenter;
    field.frame = bounds;
    return field;
}

static NSWindow *cover(NSScreen *screen, NSString *title, NSString *subtitle) {
    NSRect frame = screen.frame;
    NSWindow *win = [[NSWindow alloc] initWithContentRect:frame
                                                styleMask:NSWindowStyleMaskBorderless
                                                  backing:NSBackingStoreBuffered
                                                    defer:NO];
    win.releasedWhenClosed = NO;
    [win setFrame:frame display:NO];
    win.title = @"Poracode Computer Use Overlay";
    win.level = NSScreenSaverWindowLevel;
    win.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                             NSWindowCollectionBehaviorStationary | NSWindowCollectionBehaviorIgnoresCycle |
                             NSWindowCollectionBehaviorFullScreenAuxiliary;
    win.opaque = YES;
    win.hasShadow = NO;
    win.hidesOnDeactivate = NO;
    win.canHide = NO;
    win.backgroundColor = [NSColor colorWithWhite:0.08 alpha:1];
    CGFloat width = MAX(1, frame.size.width - 80), middle = frame.size.height / 2;
    [win.contentView
        addSubview:label(title, [NSFont boldSystemFontOfSize:34], NSMakeRect(40, middle + 8, width, 48))];
    [win.contentView
        addSubview:label(subtitle, [NSFont systemFontOfSize:18], NSMakeRect(40, middle - 36, width, 28))];
    [win orderFrontRegardless];
    return [win autorelease];
}

static bool install_tap(void) {
    CGEventType kinds[] = {kCGEventLeftMouseDown,     kCGEventLeftMouseUp,    kCGEventRightMouseDown,
                           kCGEventRightMouseUp,      kCGEventMouseMoved,     kCGEventLeftMouseDragged,
                           kCGEventRightMouseDragged, kCGEventKeyDown,        kCGEventKeyUp,
                           kCGEventFlagsChanged,      kCGEventScrollWheel,    kCGEventTabletPointer,
                           kCGEventTabletProximity,   kCGEventOtherMouseDown, kCGEventOtherMouseUp,
                           kCGEventOtherMouseDragged, (CGEventType)14};
    CGEventMask mask = 0;
    for (size_t j = 0; j < sizeof(kinds) / sizeof(*kinds); ++j) mask |= CGEventMaskBit(kinds[j]);
    tap = CGEventTapCreate(kCGHIDEventTap, kCGHeadInsertEventTap, kCGEventTapOptionDefault, mask, gate, NULL);
    if (!tap) return false;
    CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(NULL, tap, 0);
    if (!source) return false;
    CFRunLoopAddSource(CFRunLoopGetMain(), source, kCFRunLoopCommonModes);
    CFRelease(source);
    CGEventTapEnable(tap, true);
    return CGEventTapIsEnabled(tap);
}

int32_t pc_cu_guard_run(const uint8_t *title, size_t nt, const uint8_t *subtitle, size_t ns,
                        const uint8_t *snapshot, size_t size) {
    @autoreleasepool {
        if (![NSThread isMainThread]) return 3;
        signal(SIGPIPE, SIG_IGN);
        restore = strndup((const char *)snapshot, size);
        if (!restore) return 3;
        pthread_t relock, parent;
        if (pthread_create(&relock, NULL, protect, NULL) || pthread_create(&parent, NULL, lifetime, NULL))
            return 3;
        pthread_detach(relock);
        pthread_detach(parent);
        IOPMAssertionID assertion;
        (void)IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleDisplaySleep,
                                          kIOPMAssertionLevelOn, CFSTR("Poracode Locked Computer Use"),
                                          &assertion);
        if (CGDisplayRegisterReconfigurationCallback(display_changed, NULL) != kCGErrorSuccess) return 3;
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NSString *first = [[[NSString alloc] initWithBytes:title length:nt
                                                  encoding:NSUTF8StringEncoding] autorelease];
        NSString *second = [[[NSString alloc] initWithBytes:subtitle length:ns
                                                   encoding:NSUTF8StringEncoding] autorelease];
        NSMutableArray *windows = [NSMutableArray array];
        for (NSScreen *screen in NSScreen.screens) {
            NSWindow *win = cover(screen, first, second);
            if (!win) return 3;
            [windows addObject:win];
        }
        if (!windows.count || !install_tap()) return 3;
        app.presentationOptions = NSApplicationPresentationHideDock | NSApplicationPresentationHideMenuBar |
                                  NSApplicationPresentationDisableProcessSwitching |
                                  NSApplicationPresentationDisableForceQuit |
                                  NSApplicationPresentationDisableSessionTermination;
        [app activate];
        if (atomic_load(&relocking)) return 3;
        cu_brightness(restore, true);
        if (atomic_load(&relocking) || write(STDOUT_FILENO, "ready\n", 6) != 6) interrupt(NULL);
        [app run];
        // Returning from the run loop is a failure of protection. Do not
        // allow a normal exit to discard the cover on an unlocked console.
        interrupt(NULL);
        for (;;) CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.1, false);
    }
}
