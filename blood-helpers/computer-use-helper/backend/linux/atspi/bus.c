#include "bus.h"
#include <string.h>

GDBusConnection *cu_access_bus(void) {
    if (!g_getenv("DBUS_SESSION_BUS_ADDRESS") && !g_getenv("XDG_RUNTIME_DIR")) return NULL;
    GDBusConnection *session = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
    if (!session) return NULL;
    GVariant *status = g_dbus_connection_call_sync(
        session, "org.a11y.Bus", "/org/a11y/bus", PROPERTIES, "Set",
        g_variant_new("(ssv)", "org.a11y.Status", "IsEnabled", g_variant_new_boolean(TRUE)), NULL,
        G_DBUS_CALL_FLAGS_NONE, 250, NULL, NULL);
    if (status) g_variant_unref(status);
    GVariant *reply =
        g_dbus_connection_call_sync(session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress",
                                    NULL, G_VARIANT_TYPE("(s)"), G_DBUS_CALL_FLAGS_NONE, 500, NULL, NULL);
    g_object_unref(session);
    if (!reply) return NULL;
    const char *address;
    g_variant_get(reply, "(&s)", &address);
    GDBusConnection *connection = NULL;
    if (g_str_has_prefix(address, "unix:")) {
        connection = g_dbus_connection_new_for_address_sync(
            address,
            G_DBUS_CONNECTION_FLAGS_AUTHENTICATION_CLIENT | G_DBUS_CONNECTION_FLAGS_MESSAGE_BUS_CONNECTION,
            NULL, NULL, NULL);
    }
    g_variant_unref(reply);
    if (connection) g_dbus_connection_set_exit_on_close(connection, FALSE);
    return connection;
}

GVariant *cu_call(GDBusConnection *c, const Accessible *node, const char *iface, const char *method,
                  GVariant *parameters, const char *reply) {
    return cu_action_call(c, node, iface, method, parameters, reply, 0, NULL);
}

GVariant *cu_action_call(GDBusConnection *c, const Accessible *node, const char *iface, const char *method,
                         GVariant *parameters, const char *reply, uint64_t token, const char *phase) {
    if (token && pc_cu_cancelled(token)) {
        if (parameters) g_variant_unref(g_variant_ref_sink(parameters));
        return NULL;
    }
    GError *error = NULL;
    GVariant *response = g_dbus_connection_call_sync(c, node->name, node->path, iface, method, parameters,
                                                     G_VARIANT_TYPE(reply), G_DBUS_CALL_FLAGS_NONE, 500, NULL,
                                                     phase ? &error : NULL);
    if (error) {
        cu_bus_error(token, "AT-SPI", phase, error->message);
        g_error_free(error);
    }
    return response;
}

GVariant *cu_property(GDBusConnection *c, const Accessible *node, const char *iface, const char *key) {
    GVariant *wrapper = cu_call(c, node, PROPERTIES, "Get", g_variant_new("(ss)", iface, key), "(v)");
    if (!wrapper) return NULL;
    GVariant *value;
    g_variant_get(wrapper, "(v)", &value);
    g_variant_unref(wrapper);
    return value;
}

char *cu_string(GDBusConnection *c, const Accessible *node, const char *iface, const char *key) {
    GVariant *v = cu_property(c, node, iface, key);
    char *result = v && g_variant_is_of_type(v, G_VARIANT_TYPE_STRING) ? g_variant_dup_string(v, NULL) : NULL;
    if (v) g_variant_unref(v);
    return result;
}

char *cu_role(GDBusConnection *c, const Accessible *node) {
    GVariant *v = cu_call(c, node, ACCESS, "GetRoleName", NULL, "(s)");
    if (!v) return NULL;
    const char *value;
    g_variant_get(v, "(&s)", &value);
    char *result = g_ascii_strdown(value, -1);
    g_variant_unref(v);
    return result;
}

uint32_t cu_state(GDBusConnection *c, const Accessible *node) {
    GVariant *reply = cu_call(c, node, ACCESS, "GetState", NULL, "(au)");
    if (!reply) return 0;
    GVariant *words = g_variant_get_child_value(reply, 0);
    uint32_t first = 0;
    if (g_variant_n_children(words)) g_variant_get_child(words, 0, "u", &first);
    g_variant_unref(words);
    g_variant_unref(reply);
    return first;
}

bool cu_extents(GDBusConnection *c, const Accessible *node, CuRect *out) {
    GVariant *box = cu_call(c, node, COMPONENT, "GetExtents", g_variant_new("(u)", 0u), "((iiii))");
    if (!box) return false;
    g_variant_get(box, "((iiii))", &out->x, &out->y, &out->width, &out->height);
    g_variant_unref(box);
    return true;
}

Accessible *cu_ref(const char *bus, const char *path) {
    if (!cu_cacheable_reference(g_dbus_is_unique_name(bus), g_variant_is_object_path(path), path))
        return NULL;
    Accessible *node = g_new(Accessible, 1);
    node->name = g_strdup(bus);
    node->path = g_strdup(path);
    return node;
}

void cu_release_object(void *handle) {
    Accessible *node = handle;
    if (!node) return;
    g_free(node->name);
    g_free(node->path);
    g_free(node);
}
void cu_release_context(void *object) {
    g_object_unref(object);
}
bool cu_same(void *left, void *right) {
    Accessible *a = left, *b = right;
    return !strcmp(a->name, b->name) && !strcmp(a->path, b->path);
}
int32_t cu_browser(const char *s) {
    (void)s;
    return 0;
}
int32_t cu_web_access(uint32_t pid) {
    (void)pid;
    return 0;
}
