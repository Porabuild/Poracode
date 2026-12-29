#include "request.h"
#include <string.h>
#include <unistd.h>

typedef struct {
    bool done;
    uint32_t status;
    GVariant *values;
} Answer;

static void response(GDBusConnection *bus, const char *sender, const char *path, const char *iface,
                     const char *name, GVariant *parameters, void *data) {
    (void)bus;
    (void)sender;
    (void)path;
    (void)iface;
    (void)name;
    Answer *result = data;
    if (result->done || !g_variant_is_of_type(parameters, G_VARIANT_TYPE("(ua{sv})"))) return;
    uint32_t status;
    GVariant *values;
    g_variant_get(parameters, "(u@a{sv})", &status, &values);
    result->status = status;
    if (!status)
        result->values = values;
    else
        g_variant_unref(values);
    result->done = true;
}

static const char *request_phase(const char *method, bool response_seen) {
    if (!strcmp(method, "CreateSession")) return "create a session";
    if (!strcmp(method, "SelectDevices")) return "select input devices";
    if (!strcmp(method, "SelectSources")) return "select monitors";
    if (!strcmp(method, "Start")) return response_seen ? "authorize a session" : "start a session";
    return response_seen ? "capture screenshot" : "request screenshot";
}

GVariant *cu_request(GDBusConnection *bus, const char *iface, const char *method, const char *path,
                     GVariantBuilder *options, uint64_t token) {
    const char *unique = g_dbus_connection_get_unique_name(bus);
    if (!unique || pc_cu_cancelled(token)) {
        g_variant_builder_clear(options);
        return NULL;
    }
    char *sender = g_strdup(unique + 1);
    g_strdelimit(sender, ".", '_');
    char *id = g_strdup_printf("poracode_%u_%u", g_random_int(), g_random_int());
    char *predicted = g_strdup_printf(DESKTOP "/request/%s/%s", sender, id);
    g_variant_builder_add(options, "{sv}", "handle_token", g_variant_new_string(id));
    GMainContext *context = g_main_context_new();
    g_main_context_push_thread_default(context);
    Answer answer = {0};
    guint sub = g_dbus_connection_signal_subscribe(bus, PORTAL, REQUEST, "Response", predicted, NULL,
                                                   G_DBUS_SIGNAL_FLAGS_NONE, response, &answer, NULL);
    GVariant *args;
    if (!strcmp(method, "CreateSession"))
        args = g_variant_new("(a{sv})", options);
    else if (!strcmp(method, "Start"))
        args = g_variant_new("(osa{sv})", path, "", options);
    else if (!strcmp(method, "Screenshot"))
        args = g_variant_new("(sa{sv})", "", options);
    else
        args = g_variant_new("(oa{sv})", path, options);
    GError *error = NULL;
    GVariant *reply =
        g_dbus_connection_call_sync(bus, PORTAL, DESKTOP, iface, method, args, G_VARIANT_TYPE("(o)"),
                                    G_DBUS_CALL_FLAGS_NONE, 1000, NULL, &error);
    if (reply) {
        const char *request;
        g_variant_get(reply, "(&o)", &request);
        if (!strcmp(predicted, request)) {
            gint64 until = g_get_monotonic_time() + 5000000;
            while (!answer.done && !pc_cu_cancelled(token) && g_get_monotonic_time() < until) {
                if (!g_main_context_iteration(context, FALSE)) usleep(10000);
            }
            if (!answer.done)
                g_dbus_connection_call(bus, PORTAL, request, REQUEST, "Close", NULL, NULL,
                                       G_DBUS_CALL_FLAGS_NONE, 250, NULL, NULL, NULL);
        }
        g_variant_unref(reply);
    }
    if (!answer.values && !pc_cu_cancelled(token)) {
        const char *message = error                ? error->message
                              : !answer.done       ? "Portal request didn't receive a response"
                              : answer.status == 1 ? "Portal request was cancelled"
                                                   : "Portal request didn't succeed with no information";
        cu_bus_error(token, "Wayland portal could not", request_phase(method, answer.done), message);
    }
    g_clear_error(&error);
    g_dbus_connection_signal_unsubscribe(bus, sub);
    g_main_context_pop_thread_default(context);
    g_main_context_unref(context);
    g_free(sender);
    g_free(id);
    g_free(predicted);
    return answer.values;
}
