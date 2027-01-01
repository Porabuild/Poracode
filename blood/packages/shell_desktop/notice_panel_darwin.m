#import <AppKit/AppKit.h>
#import "notice_panel_darwin.h"
#import "notification.h"

// Bare executables have no notification-center bundle proxy. Use a single
// nonactivating, expiring panel in this case only. Never bypass a packaged
// app's Notification Center authorization or persist the notice contents.
@interface PCNoticePanel : NSPanel
@property(nonatomic) uint64_t ticket;
@property(nonatomic,strong) NSTimer *expiry;
@end

static PCNoticePanel *fallbackPanel;
static uint64_t panelHost;

@implementation PCNoticePanel
- (void)finish:(BOOL)clicked notify:(BOOL)notify {
    if (!self.ticket) return;
    uint64_t ident=self.ticket;
    self.ticket=0;
    [self.expiry invalidate];
    self.expiry=nil;
    [self orderOut:nil];
    self.contentView=nil;
    if (notify && panelHost) pc_notice_complete(panelHost,ident,clicked);
}
- (void)openThread:(id)sender { [self finish:YES notify:YES]; }
- (void)dismiss:(id)sender { [self finish:NO notify:YES]; }
@end

uint32_t pc_panel_open(uint64_t host) {
    @autoreleasepool {
        if (!host || [NSBundle.mainBundle.bundlePath.pathExtension isEqual:@"app"]) return 0;
        panelHost=host;
        return 1;
    }
}
void pc_panel_close(uint64_t ident) {
    @autoreleasepool {
        if (fallbackPanel.ticket==ident) [fallbackPanel finish:NO notify:NO];
    }
}
void pc_panel_shutdown(void) {
    @autoreleasepool {
        panelHost=0;
        [fallbackPanel finish:NO notify:NO];
        fallbackPanel=nil;
    }
}
uint32_t pc_panel_show(uint64_t ident,const uint8_t *title,size_t n,const uint8_t *body,size_t length) {
    @autoreleasepool {
        if (!panelHost || !ident) return 0;
        NSScreen *screen=NSScreen.mainScreen;
        if (!screen || n>65536 || length>65536) return 0;
        if (!fallbackPanel) {
            fallbackPanel=[[PCNoticePanel alloc] initWithContentRect:NSMakeRect(0,0,320,84)
                styleMask:NSWindowStyleMaskNonactivatingPanel|NSWindowStyleMaskBorderless
                backing:NSBackingStoreBuffered defer:NO];
            fallbackPanel.releasedWhenClosed=NO;
            fallbackPanel.level=NSFloatingWindowLevel;
            fallbackPanel.hasShadow=YES;
        }
        [fallbackPanel finish:NO notify:YES];
        NSString *name=[[NSString alloc] initWithBytes:title length:n encoding:NSUTF8StringEncoding];
        NSString *message=[[NSString alloc] initWithBytes:body length:length encoding:NSUTF8StringEncoding];
        if (!name || !message) return 0;
        NSButton *button=[NSButton buttonWithTitle:[NSString stringWithFormat:@"%@\n%@",name,message]
            target:fallbackPanel action:@selector(openThread:)];
        button.bordered=NO;
        button.alignment=NSTextAlignmentLeft;
        button.lineBreakMode=NSLineBreakByTruncatingTail;
        button.frame=NSMakeRect(12,4,272,76);
        NSView *view=[[NSView alloc] initWithFrame:NSMakeRect(0,0,320,84)];
        [view addSubview:button];
        NSButton *close=[NSButton buttonWithImage:[NSImage imageWithSystemSymbolName:@"xmark.circle"
            accessibilityDescription:@"Dismiss"] target:fallbackPanel action:@selector(dismiss:)];
        close.bordered=NO;
        close.frame=NSMakeRect(288,50,24,24);
        [view addSubview:close];
        fallbackPanel.contentView=view;
        fallbackPanel.ticket=ident;
        fallbackPanel.expiry=[NSTimer scheduledTimerWithTimeInterval:8 target:fallbackPanel
            selector:@selector(dismiss:) userInfo:nil repeats:NO];
        [fallbackPanel setFrameTopLeftPoint:NSMakePoint(NSMaxX(screen.visibleFrame)-336,NSMaxY(screen.visibleFrame)-16)];
        [fallbackPanel orderFrontRegardless];
        return 1;
    }
}
