#include "coordinates.h"
#include "request.h"
#include <string.h>
#include <unistd.h>

typedef struct {
    GDBusConnection *bus;
    char *session;
    GVariant *streams;
    int failure;
} Portal;

static Portal active;
static GMutex session_lock;

static void reset(Portal *p) {
    if (p->bus && p->session) {
        GVariant *reply =
            g_dbus_connection_call_sync(p->bus, PORTAL, p->session, "org.freedesktop.portal.Session", "Close",
                                        NULL, NULL, G_DBUS_CALL_FLAGS_NONE, 250, NULL, NULL);
        if (reply) g_variant_unref(reply);
    }
    if (p->bus) g_object_unref(p->bus);
    if (p->streams) g_variant_unref(p->streams);
    g_free(p->session);
    *p = (Portal){0};
}

void cu_portal_close(void) {
    g_mutex_lock(&session_lock);
    reset(&active);
    g_mutex_unlock(&session_lock);
}

static bool select_source(Portal *p, const char *restore, bool devices, uint64_t token) {
    GVariantBuilder opts;
    g_variant_builder_init(&opts, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&opts, "{sv}", "types", g_variant_new_uint32(devices ? 3 : 1));
    g_variant_builder_add(&opts, "{sv}", "persist_mode", g_variant_new_uint32(2));
    if (restore) g_variant_builder_add(&opts, "{sv}", "restore_token", g_variant_new_string(restore));
    if (!devices) {
        g_variant_builder_add(&opts, "{sv}", "multiple", g_variant_new_boolean(TRUE));
        g_variant_builder_add(&opts, "{sv}", "cursor_mode", g_variant_new_uint32(1));
    }
    GVariant *answer = cu_request(p->bus, devices ? REMOTE : SCREENCAST,
                                  devices ? "SelectDevices" : "SelectSources", p->session, &opts, token);
    if (!answer) return false;
    g_variant_unref(answer);
    return true;
}

static bool prepare(Portal *p, uint64_t token) {
    if (p->session && !g_dbus_connection_is_closed(p->bus)) return true;
    reset(p);
    GError *error = NULL;
    p->bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, &error);
    if (!p->bus) {
        cu_bus_error(token, "Wayland portal could not", "connect to the session bus",
                     error ? error->message : "no session bus");
        g_clear_error(&error);
        return false;
    }
    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    char id[64];
    g_snprintf(id, sizeof(id), "poracode_%u_%u", g_random_int(), g_random_int());
    g_variant_builder_add(&options, "{sv}", "session_handle_token", g_variant_new_string(id));
    GVariant *answer = cu_request(p->bus, REMOTE, "CreateSession", NULL, &options, token);
    if (!answer) return false;
    const char *path = NULL;
    if (g_variant_lookup(answer, "session_handle", "&s", &path) && g_variant_is_object_path(path) &&
        g_str_has_prefix(path, DESKTOP "/session/"))
        p->session = g_strdup(path);
    g_variant_unref(answer);
    if (!p->session) {
        cu_bus_error(token, "Wayland portal could not", "create a session", "invalid session handle");
        return false;
    }
    char *restore = cu_restore_token();
    bool granted = select_source(p, restore, true, token) && select_source(p, restore, false, token);
    g_free(restore);
    if (!granted) return false;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    answer = cu_request(p->bus, REMOTE, "Start", p->session, &options, token);
    if (!answer) return false;
    uint32_t devices = 0;
    p->streams = g_variant_lookup_value(answer, "streams", G_VARIANT_TYPE("a(ua{sv})"));
    if (!g_variant_lookup(answer, "devices", "u", &devices) || (devices & 3) != 3)
        p->failure = CU_NO_DEVICES;
    else if (!p->streams || !g_variant_n_children(p->streams))
        p->failure = CU_NO_MONITOR;
    granted = !p->failure;
    const char *fresh;
    if (granted && g_variant_lookup(answer, "restore_token", "&s", &fresh)) cu_store_token(fresh);
    g_variant_unref(answer);
    return granted;
}

static bool notify(Portal *p, uint64_t token, const char *phase, const char *op, GVariant *args) {
    GError *error = NULL;
    GVariant *reply =
        g_dbus_connection_call_sync(p->bus, PORTAL, DESKTOP, REMOTE, op, args, G_VARIANT_TYPE("()"),
                                    G_DBUS_CALL_FLAGS_NONE, 500, NULL, &error);
    if (!reply) {
        cu_bus_error(token, "Wayland portal could not", phase, error ? error->message : "no response");
        g_clear_error(&error);
        return false;
    }
    g_variant_unref(reply);
    return true;
}

static bool key(Portal *p, uint64_t token, uint32_t symbol, bool down) {
    if (!cu_portal_keysym(symbol)) {
        char message[64];
        g_snprintf(message, sizeof(message), "keysym 0x%x is out of range", symbol);
        p->failure = cu_diagnostic(token, CU_WAYLAND, message);
        return false;
    }
    return notify(p, token, "send keyboard input", "NotifyKeyboardKeysym",
                  g_variant_new("(oa{sv}iu)", p->session, NULL, (int32_t)symbol, (uint32_t)down));
}

static bool keyboard(Portal *p, const CuGesture *g, const uint8_t *text, size_t length, const uint32_t *keys,
                     size_t count, uint64_t token) {
    uint32_t modifiers[4];
    size_t n = cu_modifiers(g->modifiers, modifiers), held = 0;
    bool ok = true;
    for (; held < n; ++held) {
        if (pc_cu_cancelled(token) || !key(p, token, modifiers[held], true)) {
            ok = false;
            break;
        }
    }
    const char *s = (const char *)text;
    size_t at = 0;
    for (size_t j = 0; ok && (g->kind == CU_TEXT ? at < length : j < count); ++j) {
        if (pc_cu_cancelled(token)) {
            ok = false;
            break;
        }
        uint32_t symbol;
        if (g->kind == CU_TEXT) {
            symbol = cu_keysym(g_utf8_get_char(s + at));
            at = (size_t)(g_utf8_next_char(s + at) - s);
        } else
            symbol = cu_keysym(keys[j]);
        ok = key(p, token, symbol, true);
        if (!key(p, token, symbol, false)) ok = false;
    }
    while (held)
        if (!key(p, token, modifiers[--held], false)) ok = false;
    return ok;
}

static bool move_to(Portal *p, uint64_t token, double screen_x, double screen_y) {
    GVariantIter it;
    g_variant_iter_init(&it, p->streams);
    GVariant *props;
    uint32_t stream;
    while (g_variant_iter_next(&it, "(u@a{sv})", &stream, &props)) {
        int32_t x = 0, y = 0, width = 0, height = 0;
        g_variant_lookup(props, "position", "(ii)", &x, &y);
        g_variant_lookup(props, "size", "(ii)", &width, &height);
        g_variant_unref(props);
        double dx, dy;
        if (cu_stream_point((CuRect){x, y, width, height}, screen_x, screen_y, &dx, &dy))
            return notify(p, token, "move the pointer", "NotifyPointerMotionAbsolute",
                          g_variant_new("(oa{sv}udd)", p->session, NULL, stream, dx, dy));
    }
    p->failure = CU_OUTSIDE_MONITOR;
    return false;
}

static bool button(Portal *p, uint64_t token, uint32_t index, bool down) {
    return index <= 2 &&
           notify(p, token, "send pointer button input", "NotifyPointerButton",
                  g_variant_new("(oa{sv}iu)", p->session, NULL, cu_evdev(index), (uint32_t)down));
}

static bool pointer(Portal *p, const CuGesture *g, CuRect frame, const CuPoint *path, size_t steps,
                    uint64_t token) {
    if (!cu_portal_coordinates(frame, g->x, g->y, path, steps)) {
        p->failure = CU_BAD_COORDINATE;
        return false;
    }
    if (!move_to(p, token, frame.x + g->x, frame.y + g->y) || pc_cu_cancelled(token)) return false;
    if (g->kind == CU_WHEEL) {
        GVariantBuilder options;
        g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
        g_variant_builder_add(&options, "{sv}", "finish", g_variant_new_boolean(TRUE));
        return notify(p, token, "send scroll input", "NotifyPointerAxis",
                      g_variant_new("(oa{sv}dd)", p->session, &options, g->dx, g->dy));
    }
    for (uint32_t i = 0; i < g->count; i++) {
        if (pc_cu_cancelled(token)) return false;
        bool ok = button(p, token, g->button, true);
        for (size_t j = 0; ok && j < steps; j++) {
            ok = !pc_cu_cancelled(token) &&
                 move_to(p, token, (double)frame.x + path[j].x, (double)frame.y + path[j].y);
            usleep(8000);
        }
        if (!button(p, token, g->button, false) || !ok) return false;
        if (i + 1 < g->count) usleep(50000);
    }
    return true;
}

int cu_portal_input(const CuGesture *g, const uint8_t *text, size_t n, const uint32_t *keys, size_t key_count,
                    const CuPoint *path, size_t steps, uint64_t token, CuReport *out) {
    if (!g->foreground || pc_cu_cancelled(token)) return CU_BACKGROUND;
    g_mutex_lock(&session_lock);
    if (pc_cu_cancelled(token)) {
        g_mutex_unlock(&session_lock);
        return CU_SEND_FAILED;
    }
    int status = CU_PERMISSION;
    if (prepare(&active, token) && !pc_cu_cancelled(token)) {
        CuReport focus = {0};
        CuRect frame = g->window.frame;
        status = cu_atspi_focus(&g->window, token, &focus, g->kind >= CU_TEXT ? NULL : &frame);
        if (status == CU_SENT && !pc_cu_cancelled(token)) {
            bool ok = g->kind >= CU_TEXT ? keyboard(&active, g, text, n, keys, key_count, token)
                                         : pointer(&active, g, frame, path, steps, token);
            if (!ok)
                status = CU_PERMISSION;
            else
                out->notes |= 128;
        } else if (pc_cu_cancelled(token))
            status = CU_SEND_FAILED;
    }
    if (status == CU_PERMISSION && active.failure) status = active.failure;
    if (status != CU_SENT) reset(&active);
    g_mutex_unlock(&session_lock);
    return status;
}
