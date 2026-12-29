#include "../linux.h"
#include <X11/Xatom.h>
#include <X11/Xutil.h>
#include <X11/extensions/Xrandr.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>

// The helper has no other Xlib clients. Window disappearance between
// enumeration and a query is normal and must not invoke Xlib's fatal handler.
static _Thread_local int error_code;
static int xerror(Display *d, XErrorEvent *error) {
    (void)d;
    error_code = error->error_code;
    return 0;
}
static pthread_once_t init = PTHREAD_ONCE_INIT;
static void init_x11(void) {
    XInitThreads();
    XSetErrorHandler(xerror);
}

bool cu_xsync(Display *d) {
    XSync(d, False);
    int status = error_code;
    error_code = 0;
    return !status;
}

Display *cu_xopen(void) {
    if (!getenv("DISPLAY")) return NULL;
    pthread_once(&init, init_x11);
    error_code = 0;
    return XOpenDisplay(NULL);
}

static uint32_t capabilities;
static pthread_once_t probed = PTHREAD_ONCE_INIT;
static void probe(void) {
    Display *d = cu_xopen();
    capabilities = (getenv("WAYLAND_DISPLAY") ? 2u : getenv("DISPLAY") ? 1u : 0u) << 5;
    if (d) {
        capabilities |= 16;
        XCloseDisplay(d);
    }
}
uint32_t pc_cu_probe(void) {
    pthread_once(&probed, probe);
    return capabilities;
}

bool cu_desktop_bounds(CuRect *r) {
    Display *d = cu_xopen();
    if (!d) return false;
    int screen = DefaultScreen(d), event, error;
    *r = (CuRect){0, 0, DisplayWidth(d, screen), DisplayHeight(d, screen)};
    if (XRRQueryExtension(d, &event, &error)) {
        XRRScreenResources *resources = XRRGetScreenResourcesCurrent(d, RootWindow(d, screen));
        if (resources) {
            for (int i = 0; i < resources->ncrtc; i++) {
                XRRCrtcInfo *c = XRRGetCrtcInfo(d, resources, resources->crtcs[i]);
                if (!c) continue;
                if (c->mode != None) {
                    r->x = MIN(r->x, c->x);
                    r->y = MIN(r->y, c->y);
                }
                XRRFreeCrtcInfo(c);
            }
            XRRFreeScreenResources(resources);
        }
    }
    XCloseDisplay(d);
    return true;
}

static unsigned char *property(Display *d, Window w, const char *name, Atom type, int bits,
                               unsigned long *n) {
    unsigned char *data = NULL;
    Atom actual;
    int format;
    unsigned long after;
    *n = 0;
    Atom key = XInternAtom(d, name, False);
    if (XGetWindowProperty(d, w, key, 0, 262144, False, type, &actual, &format, n, &after, &data) ==
            Success &&
        actual == type && format == bits && *n && !after)
        return data;
    if (data) XFree(data);
    *n = 0;
    return NULL;
}

static Window parent_frame(Display *d, Window w) {
    for (unsigned j = 0; j < 32; j++) {
        Window root, parent, *children = NULL;
        unsigned n;
        if (!XQueryTree(d, w, &root, &parent, &children, &n)) break;
        if (children) XFree(children);
        if (!parent || parent == root || parent == w) break;
        w = parent;
    }
    return w;
}

static Window find_client(Display *d, Window frame) {
    Window todo[256] = {frame};
    size_t count = 1;
    for (size_t j = 0; j < count; ++j) {
        Window w = todo[j];
        unsigned long n;
        unsigned char *state = property(d, w, "WM_STATE", XInternAtom(d, "WM_STATE", False), 32, &n);
        if (state) {
            XFree(state);
            return w;
        }
        Window root, parent, *children = NULL;
        unsigned length;
        if (!XQueryTree(d, w, &root, &parent, &children, &length)) continue;
        for (unsigned k = 0; k < length && count < 256; ++k) todo[count++] = children[k];
        if (children) XFree(children);
    }
    return frame;
}

static bool geometry(Display *d, Window w, CuRect *out) {
    Window root, child;
    int x, y;
    unsigned width, height, border, depth;
    if (!XGetGeometry(d, w, &root, &x, &y, &width, &height, &border, &depth) || !width || !height ||
        !XTranslateCoordinates(d, w, root, 0, 0, &x, &y, &child))
        return false;
    *out = (CuRect){x, y, (int)width, (int)height};
    return true;
}

bool cu_xwindow(Display *d, Window w, XTarget *out) {
    XWindowAttributes attr;
    if (!XGetWindowAttributes(d, w, &attr) || attr.class == InputOnly) return false;
    *out = (XTarget){.id = w, .frame = parent_frame(d, w), .minimized = attr.map_state != IsViewable};
    if (!geometry(d, w, &out->client) || !geometry(d, out->frame, &out->outer)) return false;
    unsigned long n;
    unsigned long *state = (unsigned long *)property(d, w, "_NET_WM_STATE", XA_ATOM, 32, &n);
    Atom hidden = XInternAtom(d, "_NET_WM_STATE_HIDDEN", False);
    for (size_t i = 0; i < n; ++i)
        if (state[i] == hidden) out->minimized = true;
    if (state) XFree(state);
    unsigned long *pid = (unsigned long *)property(d, w, "_NET_WM_PID", XA_CARDINAL, 32, &n);
    if (pid) {
        out->pid = (uint32_t)*pid;
        XFree(pid);
    }
    unsigned long *e = (unsigned long *)property(d, w, "_NET_FRAME_EXTENTS", XA_CARDINAL, 32, &n);
    if (e && n >= 4 && e[0] <= 65535 && e[1] <= 65535 && e[2] <= 65535 && e[3] <= 65535) {
        CuRect c = out->client;
        out->outer = (CuRect){c.x - (int)e[0], c.y - (int)e[2], c.width + (int)e[0] + (int)e[1],
                              c.height + (int)e[2] + (int)e[3]};
    }
    if (e) XFree(e);
    return true;
}

bool cu_xowner(Display *d, const CuWindow *w, XTarget *t) {
    return w->id > 0 && w->id <= UINT32_MAX && cu_xwindow(d, (Window)w->id, t) &&
           (!w->pid || t->pid == w->pid);
}

static void append(CuList *list, Display *d, Window id) {
    XTarget t;
    if (!cu_xwindow(d, id, &t)) return;
    unsigned long n;
    char *title = (char *)property(d, id, "_NET_WM_NAME", XInternAtom(d, "UTF8_STRING", False), 8, &n);
    if (!title) title = (char *)property(d, id, "WM_NAME", XA_STRING, 8, &n);
    XClassHint cls = {0};
    XGetClassHint(d, id, &cls);
    char *name = cls.res_class && *cls.res_class ? cls.res_class : cls.res_name;
    char *path = cu_process_path(t.pid, name && *name ? name : title);
    if (*path || (title && *title)) {
        CuWindow info = {.id = (int64_t)id,
                         .frame = t.outer,
                         .pid = t.pid,
                         .flags = (t.minimized ? CU_MINIMIZED : 0) | (t.pid ? 0 : CU_NO_PID)};
        cu_append(list, &info, path, name, title);
    }
    g_free(path);
    if (cls.res_name) XFree(cls.res_name);
    if (cls.res_class) XFree(cls.res_class);
    if (title) XFree(title);
}

void cu_enumerate(CuList *list, bool catalog, int64_t target, uint64_t token) {
    (void)target;
    if (catalog) {
        cu_catalog(list, token);
        return;
    }
    Display *d = cu_xopen();
    if (d) {
        Window root = DefaultRootWindow(d);
        unsigned long count;
        Window *ids = (Window *)property(d, root, "_NET_CLIENT_LIST_STACKING", XA_WINDOW, 32, &count);
        bool stacked = ids != NULL;
        if (!stacked) {
            Window parent, dummy;
            unsigned n = 0;
            if (XQueryTree(d, root, &dummy, &parent, &ids, &n)) count = n;
        }
        GHashTable *seen = g_hash_table_new(g_direct_hash, g_direct_equal);
        for (unsigned long i = 0; i < count && i < 16384 && !pc_cu_cancelled(token); ++i) {
            Window id = stacked ? ids[count - 1 - i] : find_client(d, ids[i]);
            if (g_hash_table_add(seen, GSIZE_TO_POINTER(id))) append(list, d, id);
        }
        g_hash_table_unref(seen);
        if (ids) XFree(ids);
        XCloseDisplay(d);
    }
    cu_accessible_windows(list, token);
}
