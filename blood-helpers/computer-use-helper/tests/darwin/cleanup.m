// A string-only AX tree. No system window, event source or real field.
#import "../../backend/darwin/ax.h"
#include "../../backend/darwin/locked/guard.h"
#include "expect.h"

static bool alive, locked, wrote, replaced, cleared, hide_count;
static int length;
static NSString *const first = @"first";
static NSString *const second = @"second";

bool cu_guard_alive(void) { return alive; }
bool cu_screen_locked(void) { return locked; }
bool cu_interrupted(uint64_t token) { return token != 1 || wrote; }
bool cu_signed(void) { return false; }

id cu_attr(AXUIElementRef node, NSString *attribute) {
    EXPECT(![attribute isEqual:@"AXValue"]);
    if ([(id)node isEqual:@"root"])
        return [attribute isEqual:@"AXChildren"] ? @[ replaced ? second : first ] : nil;
    if ([attribute isEqual:@"AXIdentifier"]) return @"UserPasswordTextField";
    if ([attribute isEqual:@"AXNumberOfCharacters"]) return hide_count ? nil : @(length);
    return nil;
}

static AXError write_field(AXUIElementRef node, CFStringRef attribute, CFTypeRef value) {
    EXPECT(alive && locked && CFEqual(attribute, CFSTR("AXValue")));
    if (!wrote) {
        EXPECT((id)node == first && CFEqual(value, CFSTR("-")));
        wrote = true;
        length = 1;
    } else {
        EXPECT(CFEqual(value, CFSTR("")));
        if (replaced && (id)node == first) return kAXErrorInvalidUIElement;
        EXPECT((id)node == (replaced ? second : first));
        cleared = true;
    }
    return kAXErrorSuccess;
}

#define AXUIElementGetTypeID CFStringGetTypeID
#define AXUIElementSetAttributeValue write_field
#define CGEventPost(tap, event) abort()
#import "../../backend/darwin/locked/consent.m"

static void reset(void) {
    alive = locked = true;
    cleared = replaced = wrote = false;
    length = 0;
    EXPECT(present((AXUIElementRef) @"root", 1) == INTERRUPTED && wrote);
}

int main(void) {
    @autoreleasepool {
        reset();
        cu_clear_trigger(true);
        EXPECT(cleared);
        reset();
        replaced = true;
        cu_clear_trigger(true);
        EXPECT(cleared);
        hide_count = true;
        reset();
        cu_clear_trigger(true);
        EXPECT(cleared);
        hide_count = false;
        reset();
        replaced = true;
        length = 2;
        cu_clear_trigger(true);
        EXPECT(!cleared);
        reset();
        alive = false;
        cu_clear_trigger(true);
        EXPECT(!cleared);
        reset();
        locked = false;
        cu_clear_trigger(true);
        EXPECT(!cleared);
        reset();
        cu_clear_trigger(false);
        EXPECT(!cleared);
        puts("interrupted guard cleanup retained its original scope");
    }
}
