// The installed Authorization Services plug-in makes the authorization
// decision. This bridge only presents the fixed marker under an established
// cover. No session secret, credential value or user keystroke is read.
#import "../ax.h"
#import <IOKit/pwr_mgt/IOPMLib.h>
#include "guard.h"
#include <unistd.h>

// Keep the owner of our write. The system can replace the field itself
// while handling the request.
static AXUIElementRef marked_app;
enum { FIELD_MISSING = 1, FIELD_OCCUPIED = 2, INTERRUPTED = 3 };

typedef struct {
    AXUIElementRef identified, secure, user;
    unsigned secure_count, user_count;
} Candidates;

static AXUIElementRef choose(Candidates c) {
    return c.identified ?: (c.secure_count == 1 ? c.secure : NULL);
}

static bool occupied(id metadata) {
    return [metadata isKindOfClass:NSNumber.class] && [metadata longLongValue] != 0;
}

static bool unique_user(Candidates found) {
    return found.user_count == 1;
}

static Candidates inspect(AXUIElementRef app, uint64_t token, bool clearing) {
    struct Entry {
        AXUIElementRef node;
        unsigned depth;
    };
    struct Entry queue[400] = {{app, 0}};
    size_t count = 1;
    Candidates found = {0};
    NSTimeInterval deadline = NSProcessInfo.processInfo.systemUptime + 2;
    for (size_t j = 0; j < count; ++j) {
        if ((clearing ? !cu_guard_alive() : cu_interrupted(token)) ||
            NSProcessInfo.processInfo.systemUptime >= deadline)
            return (Candidates){0};
        AXUIElementRef node = queue[j].node;
        NSString *identifier = cu_attr(node, @"AXIdentifier");
        if ([identifier isEqual:@"UserPasswordTextField"]) {
            found.identified = node;
            break;
        }
        if ([identifier isEqual:@"FocusedUser"]) {
            found.user = node;
            found.user_count++;
        }
        if ([cu_attr(node, @"AXRole") isEqual:@"AXSecureTextField"] ||
            [cu_attr(node, @"AXSubrole") isEqual:@"AXSecureTextField"]) {
            found.secure = node;
            found.secure_count++;
        }
        if (queue[j].depth >= 12) continue;
        NSArray *children = cu_attr(node, @"AXChildren");
        if (![children isKindOfClass:NSArray.class]) continue;
        for (id child in children) {
            if (count == 400) break;
            if (CFGetTypeID((CFTypeRef)child) == AXUIElementGetTypeID())
                queue[count++] = (struct Entry){(AXUIElementRef)child, queue[j].depth + 1};
        }
    }
    return found;
}

static bool center(AXUIElementRef node, CGPoint *point) {
    id pos = cu_attr(node, @"AXPosition"), size = cu_attr(node, @"AXSize");
    CGPoint p;
    CGSize s;
    if (!pos || !size || CFGetTypeID((CFTypeRef)pos) != AXValueGetTypeID() ||
        CFGetTypeID((CFTypeRef)size) != AXValueGetTypeID() ||
        !AXValueGetValue((AXValueRef)pos, kAXValueCGPointType, &p) ||
        !AXValueGetValue((AXValueRef)size, kAXValueCGSizeType, &s))
        return false;
    *point = CGPointMake(p.x + s.width / 2, p.y + s.height / 2);
    return s.width > 0 && s.height > 0 && isfinite(point->x) && isfinite(point->y);
}

static bool trigger_pair(const CGPoint *user, uint64_t token) {
    CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (!src) return false;
    CGEventRef down = user ? CGEventCreateMouseEvent(src, kCGEventLeftMouseDown, *user, kCGMouseButtonLeft)
                           : CGEventCreateKeyboardEvent(src, 36, true);
    CGEventRef up = user ? CGEventCreateMouseEvent(src, kCGEventLeftMouseUp, *user, kCGMouseButtonLeft)
                         : CGEventCreateKeyboardEvent(src, 36, false);
    bool send = down && up && cu_screen_locked() && !cu_interrupted(token);
    if (send) {
        CGEventSetIntegerValueField(down, kCGEventSourceUserData, CU_TRIGGER_TAG);
        CGEventSetIntegerValueField(up, kCGEventSourceUserData, CU_TRIGGER_TAG);
        CGEventPost(kCGHIDEventTap, down);
        CGEventPost(kCGHIDEventTap, up);
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    CFRelease(src);
    return send;
}

static int present(AXUIElementRef app, uint64_t token) {
    NSTimeInterval deadline = NSProcessInfo.processInfo.systemUptime + 3;
    bool revealed = false;
    while (NSProcessInfo.processInfo.systemUptime < deadline) {
        if (cu_interrupted(token) || !cu_screen_locked()) return INTERRUPTED;
        Candidates found = inspect(app, token, false);
        AXUIElementRef field = choose(found);
        if (field) {
            id count = cu_attr(field, @"AXNumberOfCharacters");
            if (occupied(count)) return FIELD_OCCUPIED;
            if (!cu_screen_locked() || cu_interrupted(token)) return INTERRUPTED;
            if (AXUIElementSetAttributeValue(field, CFSTR("AXValue"), CFSTR("-")) != kAXErrorSuccess)
                return FIELD_MISSING;
            marked_app = (AXUIElementRef)CFRetain(app);
            for (int j = 0; j < 12; ++j) {
                if (cu_interrupted(token)) return INTERRUPTED;
                usleep(25000);
            }
            return trigger_pair(NULL, token) ? 0 : FIELD_MISSING;
        }
        if (!revealed && unique_user(found)) {
            revealed = true;
            CGPoint point;
            if (center(found.user, &point)) (void)trigger_pair(&point, token);
        }
        usleep(150000);
    }
    return FIELD_MISSING;
}

int32_t pc_cu_guard_trigger(uint64_t token) {
    @autoreleasepool {
        if (!cu_signed() || !cu_screen_locked() || cu_interrupted(token)) return INTERRUPTED;
        NSArray *apps =
            [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.loginwindow"];
        NSRunningApplication *login = apps.firstObject;
        if (login.processIdentifier <= 0) return FIELD_MISSING;
        AXUIElementRef app = AXUIElementCreateApplication(login.processIdentifier);
        if (!app) return FIELD_MISSING;
        AXUIElementSetMessagingTimeout(app, 0.5);
        IOPMAssertionID assertion;
        if (IOPMAssertionDeclareUserActivity(CFSTR("Poracode Locked Computer Use"), kIOPMUserActiveLocal,
                                             &assertion) == kIOReturnSuccess)
            IOPMAssertionRelease(assertion);
        int result = present(app, token);
        CFRelease(app);
        return result;
    }
}

void cu_clear_trigger(bool clear) {
    if (!marked_app) return;
    @autoreleasepool {
        if (clear && cu_guard_alive() && cu_screen_locked()) {
            AXUIElementRef field = choose(inspect(marked_app, 0, true));
            id count = field ? cu_attr(field, @"AXNumberOfCharacters") : nil;
            // Some providers omit count metadata, including just after an
            // interrupted write. Clear only while the same guard owns input.
            bool ours = ![count isKindOfClass:NSNumber.class] || [count longLongValue] == 1;
            if (field && ours && cu_guard_alive() && cu_screen_locked())
                (void)AXUIElementSetAttributeValue(field, CFSTR("AXValue"), CFSTR(""));
        }
        CFRelease(marked_app);
        marked_app = NULL;
    }
}
