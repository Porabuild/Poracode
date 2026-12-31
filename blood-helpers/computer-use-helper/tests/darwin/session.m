// Isolate the session probe from the console, including fast user switching.
#import <AppKit/AppKit.h>
#include "expect.h"

static NSDictionary *session;
static CFDictionaryRef snapshot(void) {
    return session ? (CFDictionaryRef)CFRetain((CFDictionaryRef)session) : NULL;
}
#define CGSessionCopyCurrentDictionary snapshot
#import "../../backend/darwin/session.m"
#undef CGSessionCopyCurrentDictionary

int main(void) {
    @autoreleasepool {
        NSString *key = (__bridge NSString *)kCGSessionOnConsoleKey;
        EXPECT(!cu_screen_locked());
        session = @{key : @YES, @"CGSSessionScreenIsLocked" : @NO};
        EXPECT(!cu_screen_locked());
        session = @{key : @NO, @"CGSSessionScreenIsLocked" : @NO};
        EXPECT(cu_screen_locked());
        session = @{key : @0};
        EXPECT(cu_screen_locked());
        session = @{key : @1, @"CGSSessionScreenIsLocked" : @1};
        EXPECT(cu_screen_locked());
        session = @{key : @"false", @"CGSSessionScreenIsLocked" : @0};
        EXPECT(!cu_screen_locked());
        session = nil;
        puts("locked and switched-away console sessions passed");
    }
}
