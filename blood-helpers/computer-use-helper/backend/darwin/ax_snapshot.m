#import "ax.h"

static NSArray *attributes(AXUIElementRef node) {
    static NSArray *keys;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        keys = [@[
            @"AXRole", @"AXTitle", @"AXDescription", @"AXValue", @"AXIdentifier", @"AXPosition", @"AXSize",
            @"AXEnabled", @"AXFocused", @"AXVisible", @"AXExpanded", @"AXChildren"
        ] retain];
    });
    CFArrayRef values = NULL;
    if (AXUIElementCopyMultipleAttributeValues(node, (CFArrayRef)keys, 0, &values) == kAXErrorSuccess &&
        values) {
        NSArray *array = [(NSArray *)values autorelease];
        if (array.count == keys.count) return array;
    }
    NSMutableArray *result = [NSMutableArray arrayWithCapacity:keys.count];
    for (NSString *key in keys) [result addObject:cu_attr(node, key) ?: NSNull.null];
    return result;
}

static NSString *string_at(NSArray *items, NSUInteger i) {
    id text = items[i];
    return [text isKindOfClass:NSString.class] && [text length] ? text : nil;
}

static bool bool_at(NSArray *items, NSUInteger i, bool fallback) {
    id value = items[i];
    return CFGetTypeID((CFTypeRef)value) == CFBooleanGetTypeID() ? [value boolValue] : fallback;
}

static bool extract(id attr, AXValueType kind, void *target) {
    return CFGetTypeID((CFTypeRef)attr) == AXValueGetTypeID() && AXValueGetType((AXValueRef)attr) == kind &&
           AXValueGetValue((AXValueRef)attr, kind, target);
}

static bool writable(AXUIElementRef node, CFStringRef field) {
    Boolean yes = false;
    return AXUIElementIsAttributeSettable(node, field, &yes) == kAXErrorSuccess && yes;
}

static uint32_t actions(AXUIElementRef node, NSString *role, bool expanded, bool value) {
    if ([role isEqual:@"AXStaticText"] || [role isEqual:@"AXImage"] || [role isEqual:@"AXSeparator"])
        return 0;
    uint32_t flags = 0;
    CFArrayRef names = NULL;
    if (AXUIElementCopyActionNames(node, &names) == kAXErrorSuccess && names) {
        NSArray *a = (NSArray *)names;
        if ([a containsObject:@"AXPress"] || [a containsObject:@"AXConfirm"]) {
            flags |= CU_INVOKE | CU_CLICK;
            if ([role containsString:@"CheckBox"] || [role containsString:@"RadioButton"] ||
                [role containsString:@"Switch"])
                flags |= CU_TOGGLE;
            if ([role containsString:@"Row"] || [role containsString:@"MenuItem"] ||
                [role containsString:@"Tab"])
                flags |= CU_SELECT;
        }
        if ([a containsObject:@"AXShowMenu"]) flags |= CU_CONTEXT;
        if ([a containsObject:@"AXScrollToVisible"]) flags |= CU_SCROLL;
        CFRelease(names);
    }
    if (expanded && writable(node, CFSTR("AXExpanded"))) flags |= CU_EXPAND | CU_COLLAPSE;
    if (value && writable(node, CFSTR("AXValue"))) flags |= CU_SET_VALUE;
    return flags;
}

static int32_t rounded(double n) {
    return isfinite(n) ? (int32_t)fmax(INT32_MIN, fmin(INT32_MAX, round(n))) : 0;
}

bool cu_describe(CuTree *tree, uint32_t index, CuAttributes *out, bool live, uint64_t token) {
    @autoreleasepool {
        AXUIElementRef node = (AXUIElementRef)tree->items[index].object;
        if (live && !cu_belongs(node, &tree->window, [NSString stringWithUTF8String:tree->title]))
            return false;
        NSArray *attr = attributes(node);
        NSString *role = string_at(attr, 0);
        if (!role && live) return false;
        NSString *name = string_at(attr, 1) ?: string_at(attr, 2);
        NSString *value = string_at(attr, 3);
        if ([attr[3] isKindOfClass:NSNumber.class]) {
            if (CFGetTypeID((CFTypeRef)attr[3]) == CFBooleanGetTypeID())
                value = [attr[3] boolValue] ? @"true" : @"false";
            else
                value = [attr[3] stringValue];
        }
        // Never expose secure text values, even if an AX provider returns one.
        if ([role containsString:@"Secure"] ||
            ([role isEqual:@"AXTextField"] && [cu_attr(node, @"AXSubrole") isEqual:@"AXSecureTextField"]))
            value = nil;
        cu_field(out, 0, (role ?: @"AXUnknown").UTF8String);
        cu_field(out, 1, name.UTF8String);
        cu_field(out, 2, value.UTF8String);
        cu_field(out, 3, string_at(attr, 4).UTF8String);
        CGPoint p = CGPointZero;
        CGSize s = CGSizeZero;
        bool position = extract(attr[5], kAXValueCGPointType, &p);
        extract(attr[6], kAXValueCGSizeType, &s);
        CuRect frame = tree->window.frame;
        out->info.bounds = (CuRect){rounded(p.x - frame.x), rounded(p.y - frame.y), rounded(fmax(0, s.width)),
                                    rounded(fmax(0, s.height))};
        bool expansion = CFGetTypeID((CFTypeRef)attr[10]) == CFBooleanGetTypeID();
        out->info.flags =
            (!bool_at(attr, 7, true) ? CU_DISABLED : 0) | (bool_at(attr, 8, false) ? CU_FOCUSED : 0) |
            (!bool_at(attr, 9, true) ? CU_OFFSCREEN : 0) | (bool_at(attr, 10, false) ? CU_EXPANDED : 0) |
            (expansion ? CU_CAN_EXPAND : 0) | (!position ? CU_NO_ORIGIN : 0) | (value ? CU_KNOWN_VALUE : 0);
        if (live) return true;
        out->info.actions = actions(node, role, expansion, value || [attr[3] isKindOfClass:NSString.class]);
        if ([attr[11] isKindOfClass:NSArray.class]) {
            for (id child in attr[11]) {
                if (pc_cu_cancelled(token)) break;
                if (CFGetTypeID((CFTypeRef)child) != AXUIElementGetTypeID() ||
                    CFEqual((CFTypeRef)child, tree->context))
                    continue;
                if (!cu_add(tree, index, (void *)CFRetain((CFTypeRef)child))) break;
            }
        }
        return true;
    }
}

int32_t cu_apply(const CuTree *tree, uint32_t index, uint32_t action, const uint8_t *value, size_t length,
                 uint64_t token) {
    @autoreleasepool {
        AXUIElementRef node = (AXUIElementRef)tree->items[index].object;
        if (!AXIsProcessTrusted() || !cu_owner(&tree->window) ||
            !cu_belongs(node, &tree->window, [NSString stringWithUTF8String:tree->title]) ||
            pc_cu_cancelled(token))
            return -1;
        switch (action) {
            case 512:
                return AXUIElementPerformAction(node, CFSTR("AXPress")) == kAXErrorSuccess;
            case CU_INVOKE:
            case CU_TOGGLE:
            case CU_SELECT:
            case CU_CLICK:
                if (AXUIElementPerformAction(node, CFSTR("AXPress")) == kAXErrorSuccess) return 1;
                return !pc_cu_cancelled(token) &&
                       AXUIElementPerformAction(node, CFSTR("AXConfirm")) == kAXErrorSuccess;
            case CU_CONTEXT:
                return AXUIElementPerformAction(node, CFSTR("AXShowMenu")) == kAXErrorSuccess;
            case CU_EXPAND:
            case CU_COLLAPSE:
                return AXUIElementSetAttributeValue(node, CFSTR("AXExpanded"),
                                                    action == CU_EXPAND ? kCFBooleanTrue : kCFBooleanFalse) ==
                       kAXErrorSuccess;
            case CU_SCROLL:
                return AXUIElementPerformAction(node, CFSTR("AXScrollToVisible")) == kAXErrorSuccess;
            case CU_SET_VALUE: {
                CFStringRef text = CFStringCreateWithBytes(NULL, value, length, kCFStringEncodingUTF8, false);
                if (!text) return 0;
                AXError result = AXUIElementSetAttributeValue(node, CFSTR("AXValue"), text);
                CFRelease(text);
                return result == kAXErrorSuccess;
            }
            default:
                return 0;
        }
    }
}
