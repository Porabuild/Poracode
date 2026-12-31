#import <ColorSync/ColorSync.h>
#import <AppKit/AppKit.h>
#include "guard.h"
#include <dlfcn.h>
#include <string.h>

static int (*get_level)(CGDirectDisplayID, float *);
static int (*set_level)(CGDirectDisplayID, float);

static bool supported(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        void *lib =
            dlopen("/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices", RTLD_LAZY);
        if (lib) {
            get_level = dlsym(lib, "DisplayServicesGetBrightness");
            set_level = dlsym(lib, "DisplayServicesSetBrightness");
        }
    });
    return get_level && set_level;
}

static NSString *identity(CGDirectDisplayID display) {
    if (!CGDisplayIsOnline(display)) return nil;
    CFUUIDRef id = CGDisplayCreateUUIDFromDisplayID(display);
    if (!id) return nil;
    NSString *name = (NSString *)CFUUIDCreateString(NULL, id);
    CFRelease(id);
    return [name autorelease];
}

static bool valid(float value) {
    return isfinite(value) && value >= 0.f && value <= 1.f;
}

char *cu_brightness_snapshot(bool enabled) {
    if (!enabled || !supported()) return strdup("[]");
    @autoreleasepool {
        CGDirectDisplayID screens[32];
        uint32_t count = 0;
        if (CGGetOnlineDisplayList(32, screens, &count) != kCGErrorSuccess) return strdup("[]");
        NSMutableArray *snapshot = [NSMutableArray array];
        for (uint32_t i = 0; i < count && i < 32; ++i) {
            float value;
            NSString *name = identity(screens[i]);
            if (name.length && !get_level(screens[i], &value) && valid(value) && value > .05f)
                [snapshot addObject:@{@"display" : @(screens[i]), @"uuid" : name, @"original" : @(value)}];
        }
        NSData *bytes = [NSJSONSerialization dataWithJSONObject:snapshot options:0 error:NULL];
        return bytes ? strndup(bytes.bytes, bytes.length) : strdup("[]");
    }
}

void cu_brightness(const char *json, bool dim) {
    if (!json || !strcmp(json, "[]") || !supported()) return;
    @autoreleasepool {
        NSData *data = [NSData dataWithBytes:json length:strlen(json)];
        NSArray *rows = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
        if (![rows isKindOfClass:NSArray.class] || rows.count > 32) return;
        for (NSDictionary *row in rows) {
            CGDirectDisplayID display = [row[@"display"] unsignedIntValue];
            if (![identity(display) isEqual:row[@"uuid"]]) continue;
            float level = [row[@"original"] floatValue];
            if (!valid(level)) continue;
            if (dim) {
                if (get_level(display, &level) || !valid(level)) continue;
                level = fminf(.05f, level);
            }
            set_level(display, level);
        }
    }
}
