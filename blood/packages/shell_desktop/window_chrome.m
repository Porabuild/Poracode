#import <AppKit/AppKit.h>

// Public ui/mac/ui_abi.h bridge. The host owns the window and its buttons.
extern void *blood_mac_nswindow(uint64_t host);

@interface PCWindowChrome : NSObject
@end

@implementation PCWindowChrome

+ (void)alignButtons:(NSWindow *)window {
    if (window.styleMask & NSWindowStyleMaskFullScreen) return;
    NSButton *close = [window standardWindowButton:NSWindowCloseButton];
    if (!close.superview) return;

    // hiddenInset puts the first button at x=12 and centers the group
    // at y=18. Keep AppKit's button sizes, spacing and hit tracking.
    NSRect frame = [close convertRect:close.bounds toView:nil];
    NSPoint target = NSMakePoint(12, NSHeight(window.frame) - 18 - NSHeight(frame) / 2);
    NSPoint delta = NSMakePoint(target.x - NSMinX(frame), target.y - NSMinY(frame));
    if (NSEqualPoints(delta, NSZeroPoint)) return;
    for (NSWindowButton kind = NSWindowCloseButton; kind <= NSWindowZoomButton; kind++) {
        NSButton *button = [window standardWindowButton:kind];
        NSRect rect = [button convertRect:button.bounds toView:nil];
        rect = [button.superview convertRect:NSOffsetRect(rect, delta.x, delta.y) fromView:nil];
        [button setFrameOrigin:rect.origin];
    }
}

+ (void)layout:(NSNotification *)note {
    [self alignButtons:note.object];
}

+ (void)stop:(NSNotification *)note {
    [NSNotificationCenter.defaultCenter removeObserver:self name:nil object:note.object];
}

+ (void)install:(NSWindow *)window {
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    for (NSString *name in @[NSWindowDidResizeNotification, NSWindowDidExitFullScreenNotification,
                             NSWindowDidBecomeKeyNotification]) {
        [center addObserver:self selector:@selector(layout:) name:name object:window];
    }
    [center addObserver:self selector:@selector(stop:) name:NSWindowWillCloseNotification object:window];
    [self alignButtons:window];
}
@end

uint32_t pc_window_chrome(uint64_t host) {
    @autoreleasepool {
        NSWindow *window = (__bridge NSWindow *)blood_mac_nswindow(host);
        if (!window) return 0;
        [PCWindowChrome install:window];
        return 1;
    }
}
