#include "bus.h"
#include <string.h>
#include <unistd.h>

static uint32_t pid_of(GDBusConnection *c, const char *name) {
    Accessible dbus = {"org.freedesktop.DBus", "/org/freedesktop/DBus"};
    GVariant *result = cu_call(c, &dbus, "org.freedesktop.DBus", "GetConnectionUnixProcessID",
                               g_variant_new("(s)", name), "(u)");
    uint32_t pid = 0;
    if (result) {
        g_variant_get(result, "(u)", &pid);
        g_variant_unref(result);
    }
    return pid;
}

static void children(GDBusConnection *c, const Accessible *app, CuList *list, const CuWindow *target,
                     Accessible **found, unsigned *matches, uint64_t token) {
    uint32_t pid = pid_of(c, app->name);
    if (target && target->pid && pid != target->pid) return;
    GVariant *rows = cu_call(c, app, ACCESS, "GetChildren", NULL, "(a(so))");
    if (!rows) return;
    char *name = cu_string(c, app, ACCESS, "Name");
    char *program = cu_process_path(pid, name);
    GVariantIter *it;
    const char *bus, *path;
    g_variant_get(rows, "(a(so))", &it);
    while (!pc_cu_cancelled(token) && g_variant_iter_next(it, "(&s&o)", &bus, &path)) {
        Accessible *child = cu_ref(bus, path);
        if (!child) continue;
        char *role = cu_role(c, child);
        CuWindow w = {
            .id = cu_accessible_id(bus, path), .pid = pid, .flags = CU_ATSPI | (pid ? 0 : CU_NO_PID)};
        if (role &&
            (strstr(role, "frame") || strstr(role, "window") || strstr(role, "alert") ||
             strstr(role, "dialog")) &&
            cu_extents(c, child, &w.frame) && w.frame.width > 0 && w.frame.height > 0) {
            if (list) {
                char *title = cu_string(c, child, ACCESS, "Name");
                if (cu_state(c, child) & STATE_ICONIFIED) w.flags |= CU_MINIMIZED;
                cu_append(list, &w, program, name, title);
                g_free(title);
            } else if (cu_accessible_candidate(target, &w)) {
                if (++*matches == 1) *found = cu_ref(bus, path);
            }
        }
        g_free(role);
        cu_release_object(child);
    }
    g_variant_iter_free(it);
    g_variant_unref(rows);
    g_free(program);
    g_free(name);
}

static Accessible *discover(GDBusConnection *c, CuList *list, const CuWindow *target, uint64_t token) {
    Accessible registry = {"org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root"};
    GVariant *apps = cu_call(c, &registry, ACCESS, "GetChildren", NULL, "(a(so))");
    if (!apps) return NULL;
    unsigned matches = 0;
    Accessible *found = NULL;
    GVariantIter *it;
    const char *name, *path;
    g_variant_get(apps, "(a(so))", &it);
    while (!pc_cu_cancelled(token) && g_variant_iter_next(it, "(&s&o)", &name, &path)) {
        Accessible *app = cu_ref(name, path);
        if (!app) continue;
        children(c, app, list, target, &found, &matches, token);
        cu_release_object(app);
        if (!list && matches > 1) break;
    }
    g_variant_iter_free(it);
    g_variant_unref(apps);
    if (matches == 1) return found;
    cu_release_object(found);
    return NULL;
}

void cu_accessible_windows(CuList *list, uint64_t token) {
    GDBusConnection *c = cu_access_bus();
    if (!c) return;
    discover(c, list, NULL, token);
    g_object_unref(c);
}

Accessible *cu_root_for_window(GDBusConnection *c, const CuWindow *w, uint64_t token) {
    return discover(c, NULL, w, token);
}

int cu_atspi_focus(const CuWindow *w, uint64_t token, CuReport *out, CuRect *live_frame) {
    GDBusConnection *c = cu_access_bus();
    if (!c) return CU_WAYLAND;
    Accessible *node = cu_root_for_window(c, w, token);
    int result = CU_GONE;
    if (node && !pc_cu_cancelled(token)) {
        result = CU_WAYLAND;
        if (cu_window_active(cu_state(c, node))) {
            out->notes |= cu_focus_notes(false);
            result = CU_SENT;
        } else if (!pc_cu_cancelled(token)) {
            GVariant *response = cu_call(c, node, COMPONENT, "GrabFocus", NULL, "(b)");
            gboolean ok = FALSE;
            if (response) {
                g_variant_get(response, "(b)", &ok);
                g_variant_unref(response);
            }
            result = ok ? CU_ATSPI_FOCUS_TIMEOUT : CU_ATSPI_FOCUS_DECLINED;
            for (int j = 0; ok && j < 20 && !pc_cu_cancelled(token); ++j) {
                if (cu_window_active(cu_state(c, node))) {
                    out->notes |= cu_focus_notes(true);
                    result = CU_SENT;
                    break;
                }
                usleep(25000);
            }
        }
    }
    if (result == CU_SENT && live_frame && !cu_extents(c, node, live_frame)) result = CU_GONE;
    cu_release_object(node);
    g_object_unref(c);
    return result;
}
