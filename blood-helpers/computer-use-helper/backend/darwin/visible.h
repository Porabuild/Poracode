#ifndef PORACODE_DARWIN_VISIBLE_WINDOW_H
#define PORACODE_DARWIN_VISIBLE_WINDOW_H
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include "../desktop.h"

static inline int32_t cu_pixel(double n) {
    return isfinite(n) ? (int32_t)fmax(INT32_MIN, fmin(INT32_MAX, round(n))) : 0;
}

static inline NSString *cu_window_text(id object) {
    return [object isKindOfClass:NSString.class] ? object : @"";
}

// Both the list and the last-resort AX title match must see the same set.
// All strings are borrowed from the CoreGraphics dictionary.
static inline bool cu_visible_window(NSDictionary *row, CuWindow *info) {
    NSNumber *layer = row[(__bridge id)kCGWindowLayer];
    NSNumber *alpha = row[(__bridge id)kCGWindowAlpha];
    NSNumber *identifier = row[(__bridge id)kCGWindowNumber];
    NSNumber *pid = row[(__bridge id)kCGWindowOwnerPID];
    if (!layer || layer.intValue || (alpha && alpha.doubleValue <= 0) || !pid || pid.longLongValue < 0 ||
        pid.longLongValue > UINT32_MAX || identifier.longLongValue <= 0)
        return false;
    NSDictionary *bounds = row[(__bridge id)kCGWindowBounds];
    CGRect r;
    if (!bounds || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &r))
        return false;
    if (cu_pixel(r.size.width) <= 1 || cu_pixel(r.size.height) <= 1) return false;
    NSString *owner = cu_window_text(row[(__bridge id)kCGWindowOwnerName]);
    NSString *title = cu_window_text(row[(__bridge id)kCGWindowName]);
    if ((!owner.length && !title.length) || [title isEqual:@"Poracode Computer Use Overlay"]) return false;
    *info = (CuWindow){.id = identifier.longLongValue,
                       .pid = pid.unsignedIntValue,
                       .frame = {cu_pixel(r.origin.x), cu_pixel(r.origin.y), cu_pixel(r.size.width),
                                 cu_pixel(r.size.height)},
                       .flags = [row[(__bridge id)kCGWindowIsOnscreen] boolValue] ? 0 : CU_MINIMIZED};
    return true;
}
#endif
