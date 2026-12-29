#import "ax.h"
#include "keys.h"
#include <dlfcn.h>
#include <unistd.h>

static void post(const CuGesture *g, CGEventRef event) {
    // Background requests can only reach the window owner's process.
    if (g->foreground)
        CGEventPost(kCGHIDEventTap, event);
    else
        CGEventPostToPid((pid_t)g->window.pid, event);
}

static bool stamp(const CuGesture *g, CGEventRef event, CuPoint pt, uint32_t click) {
    if (click) CGEventSetIntegerValueField(event, kCGMouseEventClickState, click);
    CGEventSetIntegerValueField(event, (CGEventField)40, g->window.pid);
    CGEventSetIntegerValueField(event, (CGEventField)91, g->window.id);
    CGEventSetIntegerValueField(event, (CGEventField)92, g->window.id);
    if (!g->foreground) {
        typedef void (*WindowLocation)(CGEventRef, CGPoint);
        static WindowLocation set;
        static dispatch_once_t once;
        dispatch_once(&once, ^{
            set = (WindowLocation)dlsym(RTLD_DEFAULT, "CGEventSetWindowLocation");
        });
        if (!set) return false;
        CGEventSetIntegerValueField(event, (CGEventField)51, g->window.id);
        set(event, CGPointMake((double)pt.x - g->window.frame.x, (double)pt.y - g->window.frame.y));
    }
    return true;
}

static bool mouse(const CuGesture *g, CGEventSourceRef source, CGEventType type, CuPoint pt, uint32_t click) {
    CGEventRef event =
        CGEventCreateMouseEvent(source, type, CGPointMake(pt.x, pt.y), (CGMouseButton)g->button);
    if (!event) return false;
    bool ok = stamp(g, event, pt, click);
    if (ok) post(g, event);
    CFRelease(event);
    return ok;
}

static int target_status(const CuGesture *g, NSString *title, uint64_t token) {
    if (pc_cu_cancelled(token) || !cu_owner(&g->window)) return CU_GONE;
    if (g->kind >= CU_TEXT && !cu_focused_window(&g->window, title)) return CU_FOCUS;
    if (g->foreground) {
        if (cu_screen_locked()) return CU_LOCKED;
        if (!cu_frontmost(&g->window)) return CU_FOCUS;
    }
    return pc_cu_cancelled(token) ? CU_GONE : CU_SENT;
}

static int pointer(const CuGesture *g, CGEventSourceRef source, const CuPoint *path, size_t steps,
                   uint64_t token) {
    int status = target_status(g, nil, token);
    if (status) return status;
    if (g->kind == CU_WHEEL) {
        CGEventRef event = CGEventCreateScrollWheelEvent(source, kCGScrollEventUnitPixel, 2, cu_pixel(-g->dy),
                                                         cu_pixel(g->dx));
        if (!event) return CU_SEND_FAILED;
        CGEventSetLocation(event, CGPointMake(g->start.x, g->start.y));
        bool ok = stamp(g, event, g->start, 0);
        if (ok) post(g, event);
        CFRelease(event);
        return ok ? CU_SENT : CU_BACKGROUND;
    }
    static const CGEventType down[] = {kCGEventLeftMouseDown, kCGEventRightMouseDown, kCGEventOtherMouseDown};
    static const CGEventType up[] = {kCGEventLeftMouseUp, kCGEventRightMouseUp, kCGEventOtherMouseUp};
    if (g->button > 2 || !mouse(g, source, kCGEventMouseMoved, g->start, 0)) return CU_BACKGROUND;
    for (uint32_t i = 1; i <= g->count; i++) {
        status = target_status(g, nil, token);
        if (status) return status;
        if (!mouse(g, source, down[g->button], g->start, i)) return CU_SEND_FAILED;
        CuPoint last = g->start;
        int result = CU_SENT;
        if (g->kind == CU_DRAG) {
            for (size_t j = 0; j < steps; j++) {
                result = target_status(g, nil, token);
                if (result) break;
                if (!mouse(g, source, kCGEventLeftMouseDragged, path[j], 1)) {
                    result = CU_SEND_FAILED;
                    break;
                }
                last = path[j];
                usleep(8000);
            }
        }
        // Cancellation cannot strand a pressed button.
        if (!mouse(g, source, up[g->button], last, i)) return CU_SEND_FAILED;
        if (result != CU_SENT) return result;
        if (i < g->count) usleep(50000);
    }
    return CU_SENT;
}

static bool key_pair(const CuGesture *g, CGEventSourceRef source, CGKeyCode code, uint32_t mods,
                     const UniChar *text, size_t n) {
    CGEventFlags flags =
        (mods & CU_SHIFT ? kCGEventFlagMaskShift : 0) | (mods & CU_CONTROL ? kCGEventFlagMaskControl : 0) |
        (mods & CU_ALT ? kCGEventFlagMaskAlternate : 0) | (mods & CU_META ? kCGEventFlagMaskCommand : 0);
    CGEventRef down = CGEventCreateKeyboardEvent(source, code, true);
    CGEventRef up = CGEventCreateKeyboardEvent(source, code, false);
    if (down && up) {
        CGEventSetFlags(down, flags);
        CGEventSetFlags(up, flags);
        if (n) {
            CGEventKeyboardSetUnicodeString(down, n, text);
            CGEventKeyboardSetUnicodeString(up, n, text);
        }
        post(g, down);
        post(g, up);
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return down && up;
}

static int keyboard(const CuGesture *g, NSString *title, CGEventSourceRef source, const uint8_t *text,
                    size_t length, const uint32_t *keys, size_t count, uint64_t token, CuReport *out) {
    if (g->kind == CU_TEXT) {
        NSString *s = [[[NSString alloc] initWithBytes:text length:length
                                              encoding:NSUTF8StringEncoding] autorelease];
        if (!s) return CU_SEND_FAILED;
        for (size_t i = 0; i < s.length;) {
            int status = target_status(g, title, token);
            if (status) return status;
            UniChar chunk[20];
            size_t n = MIN(20, s.length - i);
            [s getCharacters:chunk range:NSMakeRange(i, n)];
            if (n == 20 && CFStringIsSurrogateHighCharacter(chunk[19])) n--;
            if (!key_pair(g, source, 0, 0, chunk, n)) return CU_SEND_FAILED;
            i += n;
        }
    } else {
        for (size_t j = 0; j < count; j++) {
            CGKeyCode code;
            uint32_t flags = g->modifiers;
            if (!cu_keycode(keys[j], &code, &flags)) {
                out->detail = (uint32_t)j;
                return CU_UNMAPPED;
            }
            int status = target_status(g, title, token);
            if (status) return status;
            if (!key_pair(g, source, code, flags, NULL, 0)) return CU_SEND_FAILED;
        }
    }
    return CU_SENT;
}

int32_t pc_cu_send(const CuGesture *g, const uint8_t *title, size_t title_len, const uint8_t *text,
                   size_t text_len, const uint32_t *keys, size_t key_count, const CuPoint *path, size_t steps,
                   uint64_t token, CuReport *out) {
    @autoreleasepool {
        if (!cu_owner(&g->window) || pc_cu_cancelled(token)) return CU_GONE;
        if (g->foreground && cu_screen_locked()) return CU_LOCKED;
        if (g->kind != CU_ACTIVATE && !AXIsProcessTrusted()) return CU_PERMISSION;
        NSString *name = [[[NSString alloc] initWithBytes:title
                                                   length:title_len
                                                 encoding:NSUTF8StringEncoding] autorelease];
        bool changed = false;
        if (g->foreground) {
            NSRunningApplication *app =
                [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)g->window.pid];
            if (!app) return CU_GONE;
            [app unhide];
            BOOL activated = [app activateWithOptions:NSApplicationActivateAllWindows];
            bool raised = cu_focus(&g->window, name, true, &changed);
            if (!activated && !raised) return CU_ACTIVATION_FAILED;
            if (g->kind == CU_ACTIVATE) return CU_SENT;
            if (!app.active || cu_screen_locked()) return CU_FOCUS;
        } else if (g->kind == CU_KEY || g->kind == CU_TEXT) {
            if (!cu_focus(&g->window, name, false, &changed)) return CU_FOCUS;
            if (changed) out->notes |= CU_FOCUS_CHANGED;
        }
        if (pc_cu_cancelled(token)) return CU_GONE;
        CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
        if (!source) return CU_SEND_FAILED;
        out->target = g->window.id;
        int result = g->kind == CU_KEY || g->kind == CU_TEXT
                         ? keyboard(g, name, source, text, text_len, keys, key_count, token, out)
                         : pointer(g, source, path, steps, token);
        CFRelease(source);
        return result;
    }
}
