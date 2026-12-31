#import "ax.h"
#import "visible.h"
#include <dlfcn.h>

id cu_attr(AXUIElementRef node, NSString *key) {
    CFTypeRef value = NULL;
    if (node && AXUIElementCopyAttributeValue(node, (CFStringRef)key, &value) == kAXErrorSuccess)
        return [(id)value autorelease];
    return nil;
}

static AXUIElementRef as_element(id value) {
    return value && CFGetTypeID((CFTypeRef)value) == AXUIElementGetTypeID() ? (AXUIElementRef)value : NULL;
}

static bool value_of(id value, AXValueType type, void *dest) {
    return value && CFGetTypeID((CFTypeRef)value) == AXValueGetTypeID() &&
           AXValueGetType((AXValueRef)value) == type && AXValueGetValue((AXValueRef)value, type, dest);
}

static bool window_number(AXUIElementRef node, CGWindowID *id_out) {
    typedef AXError (*GetWindow)(AXUIElementRef, CGWindowID *);
    static GetWindow get;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        get = (GetWindow)dlsym(RTLD_DEFAULT, "_AXUIElementGetWindow");
    });
    return get && get(node, id_out) == kAXErrorSuccess;
}

bool cu_window_matches(AXUIElementRef node, const CuWindow *window, NSString *title) {
    pid_t pid;
    if (!node || AXUIElementGetPid(node, &pid) != kAXErrorSuccess || (uint32_t)pid != window->pid)
        return false;
    CGWindowID number;
    if (window_number(node, &number)) return number == window->id;
    if (title.length && ![title isEqual:cu_attr(node, @"AXTitle")]) return false;
    CGPoint p;
    CGSize s;
    CuRect r = window->frame;
    return value_of(cu_attr(node, @"AXPosition"), kAXValueCGPointType, &p) &&
           value_of(cu_attr(node, @"AXSize"), kAXValueCGSizeType, &s) && fabs(round(p.x) - r.x) <= 2 &&
           fabs(round(p.y) - r.y) <= 2 && fabs(round(s.width) - r.width) <= 2 &&
           fabs(round(s.height) - r.height) <= 2;
}

bool cu_belongs(AXUIElementRef node, const CuWindow *window, NSString *title) {
    AXUIElementRef owner = as_element(cu_attr(node, @"AXWindow"));
    return cu_window_matches(owner ?: node, window, title);
}

bool cu_owner(const CuWindow *w) {
    if (w->id <= 0 || w->id > UINT32_MAX || !w->pid) return false;
    CFArrayRef rows = CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, (CGWindowID)w->id);
    if (!rows) return false;
    NSDictionary *item = [(__bridge NSArray *)rows firstObject];
    bool ok = [item[(__bridge id)kCGWindowNumber] longLongValue] == w->id &&
              [item[(__bridge id)kCGWindowOwnerPID] unsignedIntValue] == w->pid &&
              [item[(__bridge id)kCGWindowLayer] intValue] == 0;
    CFRelease(rows);
    return ok;
}

static bool only_window(const CuWindow *w) {
    CFArrayRef list = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
    if (!list) return false;
    int count = 0;
    bool requested = false;
    for (NSDictionary *row in (__bridge NSArray *)list) {
        CuWindow item;
        if (!cu_visible_window(row, &item) || item.pid != w->pid) continue;
        if (item.id == w->id) requested = true;
        if (++count > 1) break;
    }
    CFRelease(list);
    return requested && count == 1;
}

static bool unambiguous(size_t matches, bool single) {
    return matches == 1 && single;
}

typedef struct {
    AXUIElementRef candidate;
    size_t count;
} TitleMatches;

static void consider(TitleMatches *found, AXUIElementRef node, NSString *requested, id actual) {
    if (requested.length && ![requested isEqual:actual]) return;
    found->candidate = node;
    ++found->count;
}

// Borrowed until the enclosing autorelease pool drains. No cross-process
// title fallback: a unique title is sufficient only for a single CG window.
AXUIElementRef cu_find_window(AXUIElementRef app, const CuWindow *w, NSString *title) {
    NSArray *windows = cu_attr(app, @"AXWindows");
    if (![windows isKindOfClass:NSArray.class]) return NULL;
    TitleMatches found = {0};
    for (id object in windows) {
        AXUIElementRef node = as_element(object);
        if (!node) continue;
        if (cu_window_matches(node, w, title)) return node;
        consider(&found, node, title, title.length ? cu_attr(node, @"AXTitle") : nil);
    }
    return unambiguous(found.count, found.count == 1 && only_window(w)) ? found.candidate : NULL;
}

bool cu_frontmost(const CuWindow *w) {
    return NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == (pid_t)w->pid;
}

static bool focused_window(AXUIElementRef app, const CuWindow *w, NSString *title) {
    return cu_window_matches(as_element(cu_attr(app, @"AXFocusedWindow")), w, title);
}

// Check the in-app destination without raising a window or writing to AX.
bool cu_focused_window(const CuWindow *w, NSString *title) {
    @autoreleasepool {
        AXUIElementRef app = AXUIElementCreateApplication((pid_t)w->pid);
        if (!app) return false;
        AXUIElementSetMessagingTimeout(app, 1.0);
        bool matches = focused_window(app, w, title);
        CFRelease(app);
        return matches;
    }
}

bool cu_focus(const CuWindow *w, NSString *title, bool raise, bool *changed) {
    if (!AXIsProcessTrusted() || !cu_owner(w)) return false;
    AXUIElementRef app = AXUIElementCreateApplication((pid_t)w->pid);
    if (!app) return false;
    AXUIElementSetMessagingTimeout(app, 1.0);
    bool already = focused_window(app, w, title);
    bool ok = already;
    if (raise || !already) {
        AXUIElementRef node = cu_find_window(app, w, title);
        if (node) {
            bool main =
                AXUIElementSetAttributeValue(node, CFSTR("AXMain"), kCFBooleanTrue) == kAXErrorSuccess;
            bool focus =
                AXUIElementSetAttributeValue(node, CFSTR("AXFocused"), kCFBooleanTrue) == kAXErrorSuccess;
            ok = main || focus;
            if (raise && AXUIElementPerformAction(node, CFSTR("AXRaise")) == kAXErrorSuccess) ok = true;
            if (!raise) ok = ok && focused_window(app, w, title);
        }
    }
    *changed = ok && !already;
    CFRelease(app);
    return ok;
}

bool cu_root(CuTree *tree, bool hit, CuPoint pt, uint64_t token) {
    @autoreleasepool {
        if (!AXIsProcessTrusted() || !cu_owner(&tree->window) || pc_cu_cancelled(token)) return false;
        AXUIElementRef app = AXUIElementCreateApplication((pid_t)tree->window.pid);
        if (!app) return false;
        AXUIElementSetMessagingTimeout(app, 1.0);
        tree->context = (void *)app;
        NSString *title = [NSString stringWithUTF8String:tree->title];
        AXUIElementRef root = NULL;
        if (hit) {
            if (AXUIElementCopyElementAtPosition(app, pt.x, pt.y, &root) != kAXErrorSuccess || !root)
                return false;
            if (!cu_belongs(root, &tree->window, title)) {
                CFRelease(root);
                return false;
            }
        } else {
            root = cu_find_window(app, &tree->window, title);
            if (!root) return false;
            CFRetain(root);
        }
        return cu_add(tree, 0, (void *)root);
    }
}

bool cu_same(void *left, void *right) {
    return CFEqual(left, right);
}
void cu_release_context(void *object) {
    CFRelease(object);
}
void cu_release_object(void *object) {
    CFRelease(object);
}
