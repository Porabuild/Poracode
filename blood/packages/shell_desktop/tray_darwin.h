#import <AppKit/AppKit.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <objc/runtime.h>
#import <unistd.h>
#import "notice_panel_darwin.h"

static __weak NSWindow *primary;
static NSMenuItem *characters;
static NSStatusItem *statusItem;
static NSMenu *building, *moreMenu, *dockMenu;
static NSUInteger nextRow;
static uint32_t menuGeneration;
static IOPMAssertionID assertions[2];

@interface PCDesktopTarget : NSObject
@end

@implementation PCDesktopTarget
- (void)choose:(NSMenuItem *)sender {
    select_row([sender.representedObject unsignedIntValue], (uint32_t)sender.tag);
}
- (void)themeChanged:(NSNotification *)note { theme_changed(); }
- (void)focus:(NSNotification *)note { reopen(); }
- (void)openURL:(NSAppleEventDescriptor *)event reply:(NSAppleEventDescriptor *)reply {
    NSString *url = [event paramDescriptorForKeyword:keyDirectObject].stringValue;
    if (url.length <= 8192 && [url.lowercaseString hasPrefix:@"poracode://"]) reopen();
}
@end

static PCDesktopTarget *target;
static NSMenu *applicationDockMenu(id self,SEL cmd,NSApplication *app) {
    (void)self;(void)cmd;(void)app;
    return dockMenu;
}

static NSString *focusName(uint32_t pid) {
    return [NSString stringWithFormat:@"com.poracode.blood.focus.%u",pid];
}
uint32_t pc_tray_focus(uint32_t pid) {
    @autoreleasepool {
        if (![NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pid]) return 0;
        [NSDistributedNotificationCenter.defaultCenter postNotificationName:focusName(pid)
            object:nil userInfo:nil deliverImmediately:YES];
        return 1;
    }
}

static NSImage *asset(NSString *file) {
    NSString *root=[NSString stringWithUTF8String:resource_root];
    NSArray *roots=@[root, NSBundle.mainBundle.resourcePath ?: root,
        [root stringByAppendingPathComponent:@"../../build"]];
    for (NSString *dir in roots) {
        NSImage *image=[[NSImage alloc] initWithContentsOfFile:[dir stringByAppendingPathComponent:file]];
        if (image.valid) return image;
    }
    return nil;
}

uint32_t pc_tray_initial(void) {
    @autoreleasepool {
        NSString *style=[NSUserDefaults.standardUserDefaults stringForKey:@"AppleInterfaceStyle"];
        return [style isEqualToString:@"Dark"] ? 2 : 1;
    }
}

void pc_tray_restore(void) {
    @autoreleasepool {
        if (NSApp.hidden) [NSApp unhide:nil];
        if (primary.miniaturized) [primary deminiaturize:nil];
    }
}
static void platform_start(void) {
    @autoreleasepool {
        for (NSWindow *window in NSApp.windows) {
            if ([window.title isEqualToString:(nightly ? @"Poracode Nightly" : @"Poracode")]) {
                primary=window;break;
            }
        }
        for (NSMenuItem *item in NSApp.mainMenu.itemArray) {
            if (!item.submenu || [item.submenu indexOfItemWithTarget:nil andAction:@selector(paste:)]<0) continue;
            characters=[item.submenu addItemWithTitle:@"Emoji & Symbols" action:@selector(orderFrontCharacterPalette:) keyEquivalent:@" "];
            characters.keyEquivalentModifierMask=NSEventModifierFlagCommand|NSEventModifierFlagControl;
            break;
        }
        target=[PCDesktopTarget new];
        NSDistributedNotificationCenter *center=NSDistributedNotificationCenter.defaultCenter;
        [center addObserver:target selector:@selector(themeChanged:) name:@"AppleInterfaceThemeChangedNotification"
            object:nil suspensionBehavior:NSNotificationSuspensionBehaviorDeliverImmediately];
        if (!standalone) return;
        [center addObserver:target selector:@selector(focus:) name:focusName(getpid())
            object:nil suspensionBehavior:NSNotificationSuspensionBehaviorDeliverImmediately];
        [NSAppleEventManager.sharedAppleEventManager setEventHandler:target
            andSelector:@selector(openURL:reply:) forEventClass:kInternetEventClass andEventID:kAEGetURL];
        // Extend the toolkit's delegate without replacing its quit/reopen handling.
        class_addMethod(object_getClass(NSApp.delegate), @selector(applicationDockMenu:),
            (IMP)applicationDockMenu, "@@:@");
        NSImage *tile=asset(nightly ? @"icon-nightly.png" : @"icon.png") ?: asset(@"app-icon.png");
        if (tile) NSApp.applicationIconImage=tile;
        NSImage *image=asset(@"tray-icon-mac@2x.png") ?: asset(@"tray-icon-mac.png");
        if (image) image.template=YES;
        else image=[tile copy] ?: [NSImage imageWithSystemSymbolName:@"terminal" accessibilityDescription:nil];
        if (!image) return;
        image.size=NSMakeSize(18,18);
        statusItem=[NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
        statusItem.button.image=image;
        statusItem.button.toolTip=nightly ? @"Poracode Nightly" : @"Poracode";
    }
}

uint32_t pc_tray_poll(void) {
    @autoreleasepool {
        NSAppearanceName name=[NSApp.effectiveAppearance bestMatchFromAppearancesWithNames:
            @[NSAppearanceNameAqua,NSAppearanceNameDarkAqua]];
        return ([name isEqualToString:NSAppearanceNameDarkAqua] ? 2u : 1u) |
            (statusItem.visible ? 4u : 0u);
    }
}
void pc_tray_begin(uint32_t generation) {
    building=[NSMenu new];
    building.autoenablesItems=NO;
    nextRow=0;
    menuGeneration=generation;
    moreMenu=nil;
}
void pc_tray_item(uint32_t kind,const uint8_t *label,size_t size) {
    @autoreleasepool {
        NSInteger row=(NSInteger)nextRow++;
        if (kind==ROW_SEPARATOR) { [building addItem:NSMenuItem.separatorItem]; return; }
        NSString *text=[[NSString alloc] initWithBytes:label length:size encoding:NSUTF8StringEncoding];
        NSMenu *parent=kind==ROW_CHILD ? moreMenu : building;
        NSMenuItem *item=[parent addItemWithTitle:text ?: @"" action:@selector(choose:) keyEquivalent:@""];
        item.target=target;
        item.tag=row;
        item.representedObject=@(menuGeneration);
        if (kind==ROW_HEADER) item.enabled=NO;
        if (kind==ROW_MORE) {
            moreMenu=[NSMenu new];
            moreMenu.autoenablesItems=NO;
            item.submenu=moreMenu;
        }
    }
}
void pc_tray_commit(void) {
    @autoreleasepool {
        statusItem.menu=building;
        dockMenu=[building copy];
        building=nil;
        moreMenu=nil;
    }
}
void pc_tray_badge(uint32_t count,uint32_t alert) {
    @autoreleasepool {
        NSApp.dockTile.badgeLabel=count ? [NSString stringWithFormat:@"%u",count] : nil;
        if (alert && !NSApp.active) [NSApp requestUserAttention:NSInformationalRequest];
    }
}
uint32_t pc_tray_power(uint32_t mask) {
    uint32_t actual=0;
    for (unsigned i=0;i<2;++i) {
        if ((mask & (1u<<i)) && !assertions[i]) {
            IOPMAssertionID handle=0;
            if (IOPMAssertionCreateWithName(i ? kIOPMAssertionTypePreventUserIdleDisplaySleep :
                kIOPMAssertionTypePreventUserIdleSystemSleep,kIOPMAssertionLevelOn,
                CFSTR("Poracode is active"),&handle)==kIOReturnSuccess) assertions[i]=handle;
        } else if (!(mask & (1u<<i)) && assertions[i]) {
            if (IOPMAssertionRelease(assertions[i])==kIOReturnSuccess) assertions[i]=0;
        }
        if (assertions[i]) actual|=1u<<i;
    }
    return actual;
}

uint32_t pc_tray_login(uint32_t enabled) {
    @autoreleasepool {
        NSString *name=nightly ? @"com.poracode.blood.nightly" : @"com.poracode.blood";
        NSString *folder=[NSHomeDirectory() stringByAppendingPathComponent:@"Library/LaunchAgents"];
        NSString *file=[folder stringByAppendingPathComponent:[name stringByAppendingPathExtension:@"plist"]];
        NSFileManager *fm=NSFileManager.defaultManager;
        NSURL *url=[NSURL fileURLWithPath:file];
        NSDictionary *old=[NSDictionary dictionaryWithContentsOfURL:url error:nil];
        if ([fm fileExistsAtPath:file] && ![old[@"Label"] isEqual:name]) return 0;
        if (!enabled) return !old || [fm removeItemAtURL:url error:nil];
        NSString *exe=NSBundle.mainBundle.executablePath;
        if (!exe.isAbsolutePath) return 0;
        NSDictionary *item=@{@"Label":name,@"ProgramArguments":@[exe,@"--startup"],
            @"RunAtLoad":@YES,@"LimitLoadToSessionType":@"Aqua"};
        return [old isEqual:item] || ([fm createDirectoryAtPath:folder withIntermediateDirectories:YES
            attributes:nil error:nil] && [item writeToURL:url error:nil]);
    }
}
static void platform_stop(void) {
    @autoreleasepool {
        [NSDistributedNotificationCenter.defaultCenter removeObserver:target];
        if (standalone) [NSAppleEventManager.sharedAppleEventManager removeEventHandlerForEventClass:kInternetEventClass andEventID:kAEGetURL];
        if (statusItem) [NSStatusBar.systemStatusBar removeStatusItem:statusItem];
        [fallbackPanel finish:NO];
        fallbackPanel=nil;
        statusItem=nil;
        dockMenu=nil;
        moreMenu=nil;
        building=nil;
        [characters.menu removeItem:characters];
        characters=nil;
        primary=nil;
        target=nil;
    }
}
