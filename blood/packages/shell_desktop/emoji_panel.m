#import <AppKit/AppKit.h>

uint32_t pc_emoji_panel(void) {
    if (![NSThread isMainThread] || !NSApp) return 0;
    @autoreleasepool {
        [NSApp orderFrontCharacterPalette:nil];
        return 1;
    }
}
