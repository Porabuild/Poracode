#import <AppKit/AppKit.h>
#import <objc/runtime.h>

// UPSTREAM(blood/hidden-inset): Align AppKit's standard controls until WindowHost supports hiddenInset placement and hover tracking.
extern void *blood_mac_nswindow(uint64_t host);

static char chromeKey;

// The window owns its observer. Neither notifications nor queued layout work
// should keep the window (or a replaced titlebar) alive.
@interface PCWindowChrome : NSObject
@property(nonatomic, weak) NSWindow *window;
@property(nonatomic, weak) NSView *titlebar;
@property(nonatomic) BOOL pending;
@end

@implementation PCWindowChrome

- (void)observeTitlebar:(NSView *)view {
    if (self.titlebar == view) return;
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    if (self.titlebar) {
        [center removeObserver:self name:NSViewFrameDidChangeNotification object:self.titlebar];
    }
    self.titlebar = view;
    if (view) {
        view.postsFrameChangedNotifications = YES;
        [center addObserver:self selector:@selector(layout:) name:NSViewFrameDidChangeNotification object:view];
    }
}

- (void)alignButtons {
    NSWindow *window = self.window;
    if (!window || (window.styleMask & NSWindowStyleMaskFullScreen)) return;
    NSButton *close = [window standardWindowButton:NSWindowCloseButton];
    [self observeTitlebar:close.superview];
    if (!close.superview) return;

    // Keep AppKit's button sizes and spacing. Convert through window
    // coordinates because the titlebar's bounds can change independently.
    NSRect frame = [close convertRect:close.bounds toView:nil];
    NSPoint target = NSMakePoint(12, NSHeight(window.frame) - 18 - NSHeight(frame) / 2);
    NSPoint delta = NSMakePoint(target.x - NSMinX(frame), target.y - NSMinY(frame));
    if (fabs(delta.x) < 0.5 && fabs(delta.y) < 0.5) return;
    for (NSWindowButton kind = NSWindowCloseButton; kind <= NSWindowZoomButton; kind++) {
        NSButton *button = [window standardWindowButton:kind];
        if (!button || !button.superview) continue;
        NSRect rect = [button convertRect:button.bounds toView:nil];
        rect = [button.superview convertRect:NSOffsetRect(rect, delta.x, delta.y) fromView:nil];
        [button setFrameOrigin:rect.origin];
    }
}

- (void)layout:(NSNotification *)note {
    if (self.pending) return;
    self.pending = YES;
    [self alignButtons];
    // AppKit may tile the buttons again after sending the notification.
    __weak NSWindow *weakWindow = self.window;
    dispatch_async(dispatch_get_main_queue(), ^{
        NSWindow *window = weakWindow;
        if (!window || objc_getAssociatedObject(window, &chromeKey) != self) return;
        [self alignButtons];
        self.pending = NO;
    });
}

- (void)stop:(NSNotification *)note {
    NSWindow *window = self.window;
    [NSNotificationCenter.defaultCenter removeObserver:self];
    self.titlebar = nil;
    self.window = nil;
    self.pending = NO;
    objc_setAssociatedObject(window, &chromeKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

+ (void)install:(NSWindow *)window {
    PCWindowChrome *observer = objc_getAssociatedObject(window, &chromeKey);
    if (observer) {
        [observer alignButtons];
        return;
    }
    observer = [PCWindowChrome new];
    observer.window = window;
    objc_setAssociatedObject(window, &chromeKey, observer, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    for (NSString *name in @[NSWindowDidResizeNotification, NSWindowDidExitFullScreenNotification,
                             NSWindowDidBecomeKeyNotification, NSWindowDidResignKeyNotification,
                             NSWindowDidEndLiveResizeNotification, NSWindowDidDeminiaturizeNotification,
                             NSWindowDidChangeBackingPropertiesNotification, NSWindowDidChangeScreenNotification,
                             NSWindowDidEndSheetNotification]) {
        [center addObserver:observer selector:@selector(layout:) name:name object:window];
    }
    [center addObserver:observer selector:@selector(stop:) name:NSWindowWillCloseNotification object:window];
    [observer layout:nil];
}
@end

uint32_t pc_emoji_panel(void) {
    if (![NSThread isMainThread] || !NSApp) return 0;
    @autoreleasepool {
        [NSApp orderFrontCharacterPalette:nil];
        return 1;
    }
}

uint32_t pc_window_chrome(uint64_t host) {
    if (![NSThread isMainThread]) return 0;
    @autoreleasepool {
        NSWindow *window = (__bridge NSWindow *)blood_mac_nswindow(host);
        if (!window) return 0;
        [PCWindowChrome install:window];
        return 1;
    }
}
