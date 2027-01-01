// clang -fobjc-arc -framework AppKit blood/tests/window-chrome-macos.m -o tmp/window-chrome
#import "../packages/shell_desktop/window_chrome.m"
#include <assert.h>

void *blood_mac_nswindow(uint64_t host) {
    return (void *)(uintptr_t)host;
}

static void drainLayout(void) {
    __block BOOL done = NO;
    dispatch_async(dispatch_get_main_queue(), ^{ done = YES; });
    while (!done) {
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
}

static void shiftButtons(NSWindow *window) {
    for (NSWindowButton kind = NSWindowCloseButton; kind <= NSWindowZoomButton; kind++) {
        NSButton *button = [window standardWindowButton:kind];
        [button setFrameOrigin:NSOffsetRect(button.frame, 3, 2).origin];
    }
}

static void checkPlacement(NSWindow *window) {
    NSButton *close = [window standardWindowButton:NSWindowCloseButton];
    NSRect rect = [close convertRect:close.bounds toView:nil];
    assert(fabs(NSMinX(rect) - 12) < 0.5);
    assert(fabs(NSHeight(window.frame) - NSMidY(rect) - 18) < 0.5);
    for (NSWindowButton kind = NSWindowCloseButton; kind <= NSWindowZoomButton; kind++) {
        NSButton *button = [window standardWindowButton:kind];
        NSRect bounds = [button convertRect:button.bounds toView:nil];
        assert(fabs(NSMidY(rect) - NSMidY(bounds)) < 0.5);
        assert([button hitTest:NSMakePoint(NSMidX(button.frame), NSMidY(button.frame))] == button);
    }
}

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1280, 800)
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable |
                      NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView
            backing:NSBackingStoreBuffered defer:NO];
        window.releasedWhenClosed = NO;
        window.titleVisibility = NSWindowTitleHidden;
        window.titlebarAppearsTransparent = YES;
        uint64_t host = (uint64_t)(__bridge void *)window;
        assert(pc_window_chrome(host) == 1);
        PCWindowChrome *observer = objc_getAssociatedObject(window, &chromeKey);
        assert(pc_window_chrome(host) == 1 && objc_getAssociatedObject(window, &chromeKey) == observer);
        drainLayout();
        checkPlacement(window);
        [window setContentSize:NSMakeSize(890, 720)];
        window.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
        drainLayout();
        checkPlacement(window);
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        for (NSString *name in @[NSWindowDidEndLiveResizeNotification, NSWindowDidResignKeyNotification,
                                 NSWindowDidDeminiaturizeNotification, NSWindowDidChangeBackingPropertiesNotification,
                                 NSWindowDidChangeScreenNotification, NSWindowDidEndSheetNotification,
                                 NSWindowDidExitFullScreenNotification, NSViewFrameDidChangeNotification]) {
            id target = [name isEqualToString:NSViewFrameDidChangeNotification] ? (id)observer.titlebar : window;
            [center postNotificationName:name object:target];
            assert(observer.pending);
            shiftButtons(window);
            drainLayout();
            assert(!observer.pending);
            checkPlacement(window);
        }
        NSView *titlebar = observer.titlebar;
        [center postNotificationName:NSWindowDidBecomeKeyNotification object:window];
        [window close];
        drainLayout();
        assert(!observer.window && !observer.titlebar && !objc_getAssociatedObject(window, &chromeKey));
        assert(!observer.pending);
        [center postNotificationName:NSViewFrameDidChangeNotification object:titlebar];
        assert(!observer.pending);
    }
    return 0;
}
