#include "../linux.h"
#include <X11/XKBlib.h>
#include <X11/extensions/XTest.h>
#include <xkbcommon/xkbcommon.h>

uint32_t cu_keysym(uint32_t token) {
    return token < CU_NAMED ? xkb_utf32_to_keysym(token) : cu_named_keysym(token);
}

static unsigned key_state(unsigned flags) {
    return (flags & CU_CONTROL ? ControlMask : 0) | (flags & CU_SHIFT ? ShiftMask : 0) |
           (flags & CU_ALT ? Mod1Mask : 0) | (flags & CU_META ? Mod4Mask : 0);
}

static int stroke(Display *d, Window client, bool foreground, uint32_t symbol, uint32_t flags,
                  CuReport *out) {
    KeyCode key = XKeysymToKeycode(d, symbol);
    if (!key || !symbol) {
        out->detail = symbol;
        return CU_UNMAPPED;
    }
    if (XkbKeycodeToKeysym(d, key, 0, 1) == symbol) flags |= CU_SHIFT;
    if (!foreground) {
        XEvent event = {0};
        XKeyEvent *e = &event.xkey;
        e->display = d;
        e->window = client;
        e->root = DefaultRootWindow(d);
        e->same_screen = True;
        e->keycode = key;
        e->state = key_state(flags);
        e->type = KeyPress;
        int ok = XSendEvent(d, client, False, KeyPressMask, &event);
        e->type = KeyRelease;
        return XSendEvent(d, client, False, KeyReleaseMask, &event) && ok ? CU_SENT : CU_SEND_FAILED;
    }
    uint32_t modifiers[4];
    size_t n = cu_modifiers(flags, modifiers), held = 0;
    int result = CU_SENT;
    for (; held < n; ++held) {
        KeyCode code = XKeysymToKeycode(d, modifiers[held]);
        if (!code || !XTestFakeKeyEvent(d, code, True, CurrentTime)) {
            result = CU_SEND_FAILED;
            break;
        }
    }
    if (!result) {
        bool ok = XTestFakeKeyEvent(d, key, True, CurrentTime);
        if (!XTestFakeKeyEvent(d, key, False, CurrentTime) || !ok) result = CU_SEND_FAILED;
    }
    while (held) {
        KeyCode code = XKeysymToKeycode(d, modifiers[--held]);
        if (!XTestFakeKeyEvent(d, code, False, CurrentTime)) result = CU_SEND_FAILED;
    }
    return result;
}

int cu_xkey(Display *d, XTarget *w, const CuGesture *g, const uint8_t *text, size_t length,
            const uint32_t *keys, size_t n, uint64_t token, CuReport *out) {
    if (!g->foreground) {
        XWindowAttributes attr;
        long required = KeyPressMask | KeyReleaseMask;
        if (!XGetWindowAttributes(d, w->id, &attr) || (attr.all_event_masks & required) != required)
            return CU_CORE_EVENTS;
        if (g->modifiers) out->notes |= CU_MODIFIERS_ONLY;
    }
    out->target = (int64_t)w->id;
    const char *s = (const char *)text;
    size_t at = 0;
    for (size_t j = 0; g->kind == CU_TEXT ? at < length : j < n; ++j) {
        if (pc_cu_cancelled(token) || (g->foreground && !cu_xactive(d, w))) return CU_SEND_FAILED;
        uint32_t key;
        if (g->kind == CU_TEXT) {
            key = g_utf8_get_char(s + at);
            at = (size_t)(g_utf8_next_char(s + at) - s);
        } else
            key = keys[j];
        int rc = stroke(d, w->id, g->foreground, cu_keysym(key), g->modifiers, out);
        if (rc) return rc;
    }
    return CU_SENT;
}
