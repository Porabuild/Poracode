#include "../linux.h"
#include "pointer.h"
#include <X11/Xatom.h>
#include <X11/extensions/XTest.h>
#include <X11/extensions/XInput2.h>
#include <X11/extensions/Xfixes.h>
#include <string.h>
#include <unistd.h>

static bool belongs(Display *d, Window child, const XTarget *w) {
    for (unsigned j = 0; j < 32 && child > PointerRoot; ++j) {
        if (child == w->id || child == w->frame) return true;
        Window root, parent, *items = NULL;
        unsigned n;
        if (!XQueryTree(d, child, &root, &parent, &items, &n)) return false;
        if (items) XFree(items);
        if (!parent || parent == root || parent == child) break;
        child = parent;
    }
    return false;
}

bool cu_xactive(Display *d, XTarget *w) {
    Window focus;
    int revert;
    if (XGetInputFocus(d, &focus, &revert) && belongs(d, focus, w)) return true;
    Atom type;
    int format;
    unsigned long count, remain;
    unsigned char *data = NULL;
    bool ok = XGetWindowProperty(d, DefaultRootWindow(d), XInternAtom(d, "_NET_ACTIVE_WINDOW", False), 0, 1,
                                 False, XA_WINDOW, &type, &format, &count, &remain, &data) == Success &&
              type == XA_WINDOW && format == 32 && count && data &&
              (*(Window *)data == w->id || *(Window *)data == w->frame);
    if (data) XFree(data);
    return ok;
}

int cu_xactivate(Display *d, XTarget *w, uint64_t token) {
    XEvent event = {0};
    event.xclient.type = ClientMessage;
    event.xclient.window = w->id;
    event.xclient.message_type = XInternAtom(d, "_NET_ACTIVE_WINDOW", False);
    event.xclient.format = 32;
    event.xclient.data.l[0] = 2;
    event.xclient.data.l[1] = CurrentTime;
    if (pc_cu_cancelled(token) || !XSendEvent(d, DefaultRootWindow(d), False,
                                              SubstructureRedirectMask | SubstructureNotifyMask, &event))
        return CU_ACTIVATION_FAILED;
    XFlush(d);
    for (int j = 0; j < 50 && !pc_cu_cancelled(token); ++j) {
        if (cu_xactive(d, w)) return CU_SENT;
        usleep(10000);
    }
    return CU_ACTIVATION_FAILED;
}

static bool client_point(XTarget *w, CuPoint p) {
    return p.x >= w->client.x && p.y >= w->client.y && p.x < w->client.x + w->client.width &&
           p.y < w->client.y + w->client.height;
}

static Window deepest(Display *d, Window client, CuPoint p) {
    Window target = client, child;
    int x, y;
    for (int j = 0; j < 32; ++j) {
        if (!XTranslateCoordinates(d, DefaultRootWindow(d), target, p.x, p.y, &x, &y, &child) || !child ||
            child == target)
            break;
        target = child;
    }
    return target;
}

// XI2-only applications do not accept synthetic core input. Detect this
// without changing event selections, pointer barriers, grabs or cursor state.
static bool selects(Display *d, Window target, long required) {
    XWindowAttributes attr;
    if (!XGetWindowAttributes(d, target, &attr)) return false;
    if ((attr.all_event_masks & required) == required) return true;
    int opcode, event, err;
    if (XQueryExtension(d, "XInputExtension", &opcode, &event, &err)) {
        int major = 2, minor = 0;
        if (XIQueryVersion(d, &major, &minor) == Success) {
            int n = 0;
            XIEventMask *masks = XIGetSelectedEvents(d, target, &n);
            if (masks) XFree(masks);
        }
    }
    return false;
}

static bool motion(Display *d, Window target, CuPoint pt, bool foreground, bool drag) {
    if (foreground) return XTestFakeMotionEvent(d, DefaultScreen(d), pt.x, pt.y, CurrentTime);
    XEvent ev = {0};
    Window child;
    XMotionEvent *e = &ev.xmotion;
    e->display = d;
    e->type = MotionNotify;
    e->root = DefaultRootWindow(d);
    e->window = target;
    e->same_screen = True;
    e->x_root = pt.x;
    e->y_root = pt.y;
    e->state = drag ? Button1Mask : 0;
    if (!XTranslateCoordinates(d, e->root, target, pt.x, pt.y, &e->x, &e->y, &child)) return false;
    return XSendEvent(d, target, False, drag ? ButtonMotionMask : PointerMotionMask, &ev);
}

static bool button(Display *d, Window target, CuPoint pt, bool foreground, unsigned number, bool press) {
    if (foreground) return XTestFakeButtonEvent(d, number, press, CurrentTime);
    XEvent ev = {0};
    Window child;
    XButtonEvent *e = &ev.xbutton;
    e->display = d;
    e->type = press ? ButtonPress : ButtonRelease;
    e->root = DefaultRootWindow(d);
    e->window = target;
    e->same_screen = True;
    e->x_root = pt.x;
    e->y_root = pt.y;
    e->button = number;
    e->state = press || number > 5 ? 0 : (Button1Mask << (number - 1));
    if (!XTranslateCoordinates(d, e->root, target, pt.x, pt.y, &e->x, &e->y, &child)) return false;
    return XSendEvent(d, target, False, press ? ButtonPressMask : ButtonReleaseMask, &ev);
}

static int pointer(Display *d, XTarget *w, const CuGesture *g, const CuPoint *points, size_t steps,
                   uint64_t token, CuReport *out) {
    CuPoint start, path[200];
    bool fg = g->foreground;
    if (steps > G_N_ELEMENTS(path) || !cu_frame_point(g->window.frame, w->outer, g->start, &start))
        return CU_BAD_COORDINATE;
    if (!fg && !client_point(w, start)) return CU_DECORATION;
    for (size_t j = 0; j < steps; ++j) {
        if (!cu_frame_point(g->window.frame, w->outer, points[j], &path[j])) return CU_BAD_COORDINATE;
        if (!fg && !client_point(w, path[j])) return CU_DECORATION;
    }
    Window target = fg ? w->id : deepest(d, w->id, start);
    long masks = ButtonPressMask | ButtonReleaseMask;
    if (g->kind == CU_DRAG) masks |= ButtonMotionMask;
    if (!fg && !selects(d, target, masks)) return CU_CORE_EVENTS;
    out->target = (int64_t)target;
    if (pc_cu_cancelled(token) || (fg && !cu_xactive(d, w)) || !motion(d, target, start, fg, false))
        return CU_SEND_FAILED;
    if (g->kind == CU_DRAG) {
        if (!button(d, target, start, fg, 1, true)) return CU_SEND_FAILED;
        CuPoint last = start;
        int result = CU_SENT;
        for (size_t i = 0; i < steps; ++i) {
            if (pc_cu_cancelled(token) || (fg && !cu_xactive(d, w)) ||
                !motion(d, target, path[i], fg, true)) {
                result = CU_SEND_FAILED;
                break;
            }
            last = path[i];
            XFlush(d);
            usleep(8000);
        }
        if (!button(d, target, last, fg, 1, false)) return CU_SEND_FAILED;
        return result;
    }
    for (int axis = 0; axis < (g->kind == CU_WHEEL ? 2 : 1); ++axis) {
        double delta = axis ? g->dx : g->dy;
        unsigned number = g->button == 1 ? 3 : g->button == 2 ? 2 : 1;
        unsigned count = g->count;
        if (g->kind == CU_WHEEL) {
            number = (axis ? 6 : 4) + (delta >= 0);
            count = cu_wheel_steps(delta);
        }
        for (unsigned j = 0; j < count; ++j) {
            if (pc_cu_cancelled(token) || (fg && !cu_xactive(d, w))) return CU_SEND_FAILED;
            bool press = button(d, target, start, fg, number, true);
            bool release = button(d, target, start, fg, number, false);
            if (!press || !release) return CU_SEND_FAILED;
            if (g->kind == CU_PRESS && j + 1 < count) {
                XFlush(d);
                usleep(50000);
            }
        }
    }
    return CU_SENT;
}

int32_t pc_cu_send(const CuGesture *g, const uint8_t *title, size_t title_len, const uint8_t *text,
                   size_t text_len, const uint32_t *keys, size_t count, const CuPoint *path, size_t steps,
                   uint64_t token, CuReport *out) {
    (void)title;
    (void)title_len;
    if (g->window.flags & CU_ATSPI) {
        if (!g->foreground) return CU_BACKGROUND;
        if (g->kind == CU_ACTIVATE) return cu_atspi_focus(&g->window, token, out, NULL);
        return cu_portal_input(g, text, text_len, keys, count, path, steps, token, out);
    }
    Display *d = cu_xopen();
    if (!d) return CU_GONE;
    XTarget target;
    int result = CU_SENT;
    if (!cu_xowner(d, &g->window, &target) || pc_cu_cancelled(token))
        result = CU_GONE;
    else if (!g->foreground && target.minimized)
        result = CU_MINIMIZED_WINDOW;
    else if (g->foreground) {
        result = cu_xactivate(d, &target, token);
        if (result == CU_SENT && g->kind == CU_ACTIVATE) out->notes |= CU_VERIFIED;
        int e, err, major, minor;
        if (g->kind != CU_ACTIVATE && !XTestQueryExtension(d, &e, &err, &major, &minor))
            result = CU_SEND_FAILED;
    }
    if (!result && pc_cu_cancelled(token)) result = CU_SEND_FAILED;
    if (!result && g->kind != CU_ACTIVATE) {
        if (g->kind == CU_TEXT || g->kind == CU_KEY)
            result = cu_xkey(d, &target, g, text, text_len, keys, count, token, out);
        else if (g->foreground && !cu_xowner(d, &g->window, &target))
            result = CU_GONE;
        else
            result = pointer(d, &target, g, path, steps, token, out);
    }
    if (!cu_xsync(d) && !result) result = CU_SEND_FAILED;
    XCloseDisplay(d);
    return result;
}
