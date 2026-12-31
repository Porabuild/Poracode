/* Focused mocked tests for the Linux notification adapter.
 *
 * No real D-Bus, GLib, pthread worker or notification is used. The adapter's
 * runtime API table is filled with local mocks and callbacks are driven by
 * hand. Build/run on Linux:
 *   cc -std=c11 -pthread -Wall -Wextra -Werror notice_linux_tests.c -ldl -o notice_linux_tests
 *   ./notice_linux_tests
 */
#include "../packages/shell_desktop/notification.h"
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../packages/shell_desktop/notices_linux.h"

static int mock_conn_tag, mock_loop_tag, mock_cancel_tag, mock_message_tag;
static int mock_builder_tag, mock_variant_tag, mock_reply_tag, mock_bool_tag;

static unsigned mock_complete_count;
static uint64_t mock_complete_host, mock_complete_ident;
static uint32_t mock_complete_clicked;
static unsigned mock_call_count, mock_send_count, mock_unsubscribe_count;
static unsigned mock_unref_count, mock_object_unref_count, mock_cancel_count;
static unsigned mock_quit_count, mock_builder_add_count;
static int mock_actions_default_ok, mock_builder_type_ok;
static char *mock_last_app, *mock_last_icon, *mock_last_summary, *mock_last_body;
static uint32_t mock_last_u32;
static int mock_last_timeout = 12345;
static const char *mock_last_method;

static uint32_t mock_variant_u, mock_variant_reason;
static const char *mock_variant_action;
static int mock_reply_ok;

static pc_async_ready mock_call_cb;
static pc_gpointer mock_call_data;

static pc_source_func mock_invoke_fn[128];
static pc_gpointer mock_invoke_data[128];
static size_t mock_invoke_head, mock_invoke_tail;

static char *copy_text(const char *text) {
    if (!text) return NULL;
    size_t n = strlen(text) + 1;
    char *out = (char *)malloc(n);
    assert(out);
    memcpy(out, text, n);
    return out;
}

static void replace_text(char **slot, const char *text) {
    free(*slot);
    *slot = copy_text(text ? text : "");
}

static void *mock_main_context_new(void) { return &mock_conn_tag; }
static void mock_main_context_unref(void *v) { (void)v; }
static void mock_main_context_push(void *v) { (void)v; }
static void mock_main_context_pop(void *v) { (void)v; }
static void mock_invoke_full(void *ctx, pc_gint priority, pc_source_func fn,
                             pc_gpointer data, pc_destroy_func notify) {
    (void)ctx; (void)priority; (void)notify;
    assert(mock_invoke_tail < sizeof(mock_invoke_fn) / sizeof(mock_invoke_fn[0]));
    mock_invoke_fn[mock_invoke_tail] = fn;
    mock_invoke_data[mock_invoke_tail] = data;
    ++mock_invoke_tail;
}
static void *mock_main_loop_new(void *ctx, pc_gboolean running) {
    (void)ctx; (void)running; return &mock_loop_tag;
}
static void mock_main_loop_run(void *v) { (void)v; }
static void mock_main_loop_quit(void *v) { (void)v; ++mock_quit_count; }
static void mock_main_loop_unref(void *v) { (void)v; }
static void *mock_idle_source_new(void) { return &mock_variant_tag; }
static void mock_source_set_callback(void *source, pc_source_func fn,
                                     pc_gpointer data, pc_destroy_func notify) {
    (void)source; (void)fn; (void)data; (void)notify;
}
static pc_guint mock_source_attach(void *source, void *ctx) {
    (void)source; (void)ctx; return 1;
}
static void mock_source_unref(void *v) { (void)v; }

static void mock_variant_get(void *value, const char *format, ...) {
    (void)value;
    va_list ap;
    va_start(ap, format);
    if (strcmp(format, "(u)") == 0) {
        uint32_t *id = va_arg(ap, uint32_t *);
        assert(id);
        *id = mock_variant_u;
    } else if (strcmp(format, "(uu)") == 0) {
        uint32_t *id = va_arg(ap, uint32_t *);
        uint32_t *reason = va_arg(ap, uint32_t *);
        assert(id && reason);
        *id = mock_variant_u;
        *reason = mock_variant_reason;
    } else if (strcmp(format, "(u&s)") == 0) {
        uint32_t *id = va_arg(ap, uint32_t *);
        const char **action = va_arg(ap, const char **);
        assert(id && action);
        *id = mock_variant_u;
        *action = mock_variant_action;
    } else {
        assert(0 && "unexpected variant_get format");
    }
    va_end(ap);
}

static void *mock_variant_new(const char *format, ...) {
    va_list ap;
    va_start(ap, format);
    if (strcmp(format, "(susss@as@a{sv}i)") == 0) {
        const char *app = va_arg(ap, const char *);
        unsigned replaces = va_arg(ap, unsigned);
        const char *icon = va_arg(ap, const char *);
        const char *summary = va_arg(ap, const char *);
        const char *body = va_arg(ap, const char *);
        (void)va_arg(ap, void *);
        (void)va_arg(ap, void *);
        int timeout = va_arg(ap, int);
        assert(replaces == 0);
        replace_text(&mock_last_app, app);
        replace_text(&mock_last_icon, icon);
        replace_text(&mock_last_summary, summary);
        replace_text(&mock_last_body, body);
        mock_last_timeout = timeout;
    } else if (strcmp(format, "(u)") == 0) {
        mock_last_u32 = va_arg(ap, unsigned);
    } else {
        assert(0 && "unexpected variant_new format");
    }
    va_end(ap);
    return &mock_variant_tag;
}

static void *mock_variant_new_strv(const char *const *strings, pc_gssize length) {
    assert(length == -1);
    assert(strings && strings[0] && strcmp(strings[0], "default") == 0);
    assert(strings[1] && strcmp(strings[1], "Open") == 0 && !strings[2]);
    mock_actions_default_ok = 1;
    return &mock_variant_tag;
}

static void *mock_variant_new_boolean(pc_gboolean value) {
    (void)value;
    return &mock_bool_tag;
}

static void *mock_variant_builder_new(const void *type) {
    mock_builder_add_count = 0;
    mock_builder_type_ok = type && strcmp((const char *)type, "a{sv}") == 0;
    return &mock_builder_tag;
}

static void mock_variant_builder_add(void *builder, const char *format, ...) {
    (void)builder;
    assert(strcmp(format, "{sv}") == 0);
    va_list ap;
    va_start(ap, format);
    const char *key = va_arg(ap, const char *);
    (void)va_arg(ap, void *);
    assert(key && strcmp(key, "suppress-sound") == 0);
    ++mock_builder_add_count;
    va_end(ap);
}

static void *mock_variant_builder_end(void *builder) { (void)builder; return &mock_variant_tag; }
static void mock_variant_builder_unref(void *builder) { (void)builder; }
static void mock_variant_unref(void *value) { (void)value; ++mock_unref_count; }
static void mock_object_unref(void *object) { (void)object; ++mock_object_unref_count; }

static void mock_dbus_connection_call(void *conn, const char *bus_name,
                                      const char *path, const char *interface,
                                      const char *method, void *parameters,
                                      const void *reply_type, pc_gint flags,
                                      pc_gint timeout, void *cancellable,
                                      pc_async_ready callback, pc_gpointer data) {
    assert(conn == &mock_conn_tag);
    assert(strcmp(bus_name, "org.freedesktop.Notifications") == 0);
    assert(strcmp(path, "/org/freedesktop/Notifications") == 0);
    assert(strcmp(interface, "org.freedesktop.Notifications") == 0);
    assert(strcmp(method, "Notify") == 0);
    assert(parameters == &mock_variant_tag);
    assert(reply_type && strcmp((const char *)reply_type, "(u)") == 0);
    assert(flags == 0 && timeout == -1 && cancellable == &mock_cancel_tag);
    ++mock_call_count;
    mock_call_cb = callback;
    mock_call_data = data;
}

static void *mock_dbus_connection_call_finish(void *conn, void *result, void **error) {
    (void)conn; (void)result; (void)error;
    return mock_reply_ok ? &mock_reply_tag : NULL;
}

static pc_guint mock_signal_subscribe(void *conn, const char *sender,
                                      const char *interface, const char *member,
                                      const char *path, const char *arg0,
                                      pc_gint flags, pc_signal_cb callback,
                                      pc_gpointer data, pc_destroy_func notify) {
    (void)conn; (void)sender; (void)interface; (void)member; (void)path;
    (void)arg0; (void)flags; (void)callback; (void)data; (void)notify;
    return 0;
}
static void mock_signal_unsubscribe(void *conn, pc_guint subscription) {
    (void)conn; (void)subscription; ++mock_unsubscribe_count;
}
static void *mock_message_new_method_call(const char *name, const char *path,
                                          const char *interface, const char *method) {
    assert(strcmp(name, "org.freedesktop.Notifications") == 0);
    assert(strcmp(path, "/org/freedesktop/Notifications") == 0);
    assert(strcmp(interface, "org.freedesktop.Notifications") == 0);
    mock_last_method = method;
    return &mock_message_tag;
}
static void mock_message_set_flags(void *message, pc_gint flags) {
    (void)message;
    assert(flags == 1);
}
static void mock_message_set_body(void *message, void *body) { (void)message; (void)body; }
static pc_gboolean mock_send_message(void *conn, void *message, pc_gint flags,
                                     void *out_serial, void **error) {
    assert(conn == &mock_conn_tag);
    assert(message == &mock_message_tag);
    assert(flags == 0 && !out_serial && !error);
    ++mock_send_count;
    return 1;
}
static void *mock_cancellable_new(void) { return &mock_cancel_tag; }
static void mock_cancellable_cancel(void *c) { (void)c; ++mock_cancel_count; }

void pc_notice_complete(uint64_t host, uint64_t ident, uint32_t clicked) {
    ++mock_complete_count;
    mock_complete_host = host;
    mock_complete_ident = ident;
    mock_complete_clicked = clicked;
}

static void install_api(void) {
    pc_linux_api.main_context_new = mock_main_context_new;
    pc_linux_api.main_context_unref = mock_main_context_unref;
    pc_linux_api.main_context_push_thread_default = mock_main_context_push;
    pc_linux_api.main_context_pop_thread_default = mock_main_context_pop;
    pc_linux_api.main_context_invoke_full = mock_invoke_full;
    pc_linux_api.main_loop_new = mock_main_loop_new;
    pc_linux_api.main_loop_run = mock_main_loop_run;
    pc_linux_api.main_loop_quit = mock_main_loop_quit;
    pc_linux_api.main_loop_unref = mock_main_loop_unref;
    pc_linux_api.idle_source_new = mock_idle_source_new;
    pc_linux_api.source_set_callback = mock_source_set_callback;
    pc_linux_api.source_attach = mock_source_attach;
    pc_linux_api.source_unref = mock_source_unref;
    pc_linux_api.variant_new = mock_variant_new;
    pc_linux_api.variant_new_strv = mock_variant_new_strv;
    pc_linux_api.variant_new_boolean = mock_variant_new_boolean;
    pc_linux_api.variant_builder_new = mock_variant_builder_new;
    pc_linux_api.variant_builder_add = mock_variant_builder_add;
    pc_linux_api.variant_builder_end = mock_variant_builder_end;
    pc_linux_api.variant_builder_unref = mock_variant_builder_unref;
    pc_linux_api.variant_get = mock_variant_get;
    pc_linux_api.variant_unref = mock_variant_unref;
    pc_linux_api.object_unref = mock_object_unref;
    pc_linux_api.dbus_connection_call = mock_dbus_connection_call;
    pc_linux_api.dbus_connection_call_finish = mock_dbus_connection_call_finish;
    pc_linux_api.dbus_connection_signal_subscribe = mock_signal_subscribe;
    pc_linux_api.dbus_connection_signal_unsubscribe = mock_signal_unsubscribe;
    pc_linux_api.dbus_message_new_method_call = mock_message_new_method_call;
    pc_linux_api.dbus_message_set_flags = mock_message_set_flags;
    pc_linux_api.dbus_message_set_body = mock_message_set_body;
    pc_linux_api.dbus_connection_send_message = mock_send_message;
    pc_linux_api.cancellable_new = mock_cancellable_new;
    pc_linux_api.cancellable_cancel = mock_cancellable_cancel;
    pc_linux_api_state = 1;
}

static void reset_all(void) {
    free(mock_last_app);
    free(mock_last_icon);
    free(mock_last_summary);
    free(mock_last_body);
    mock_last_app = mock_last_icon = mock_last_summary = mock_last_body = NULL;
    mock_complete_count = 0;
    mock_complete_host = mock_complete_ident = 0;
    mock_complete_clicked = 0;
    mock_call_count = mock_send_count = mock_unsubscribe_count = 0;
    mock_unref_count = mock_object_unref_count = mock_cancel_count = 0;
    mock_quit_count = mock_builder_add_count = 0;
    mock_actions_default_ok = mock_builder_type_ok = 0;
    mock_last_u32 = 0;
    mock_last_timeout = 12345;
    mock_last_method = NULL;
    mock_variant_u = mock_variant_reason = 0;
    mock_variant_action = NULL;
    mock_reply_ok = 0;
    mock_call_cb = NULL;
    mock_call_data = NULL;
    mock_invoke_head = mock_invoke_tail = 0;

    pthread_mutex_lock(&pc_linux_lock);
    for (size_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
        pc_linux_clear_ticket_locked(&pc_linux_tickets[i]);
    }
    pc_linux_next_token = 0;
    pc_linux_active = 1;
    pc_linux_shutting_down = 0;
    pc_linux_bus_failed = 0;
    pc_linux_worker_ready = 1;
    pc_linux_worker_failed = 0;
    pc_linux_thread_live = 0;
    pc_linux_host = 77;
    pc_linux_ctx = &mock_conn_tag;
    pc_linux_shutdown_count = 0;
    pthread_mutex_unlock(&pc_linux_lock);

    pc_linux_loop = &mock_loop_tag;
    pc_linux_conn = &mock_conn_tag;
    pc_linux_cancel = &mock_cancel_tag;
    pc_linux_action_sub = 0;
    pc_linux_closed_sub = 0;
    pc_linux_pending_ops = 0;
    pc_linux_stopping = 0;
    pc_linux_finished = 0;
}

static void run_one_invoke(void) {
    assert(mock_invoke_head < mock_invoke_tail);
    pc_source_func fn = mock_invoke_fn[mock_invoke_head];
    pc_gpointer data = mock_invoke_data[mock_invoke_head];
    ++mock_invoke_head;
    assert(fn);
    assert(fn(data) == 0);
}

static void deliver_reply(uint32_t server_id) {
    assert(mock_call_cb);
    mock_reply_ok = 1;
    mock_variant_u = server_id;
    pc_async_ready cb = mock_call_cb;
    pc_gpointer data = mock_call_data;
    mock_call_cb = NULL;
    cb(&mock_conn_tag, &mock_reply_tag, data);
}

static void deliver_failure(void) {
    assert(mock_call_cb);
    mock_reply_ok = 0;
    pc_async_ready cb = mock_call_cb;
    pc_gpointer data = mock_call_data;
    mock_call_cb = NULL;
    cb(&mock_conn_tag, &mock_reply_tag, data);
}

static void send_signal(const char *member, uint32_t server_id, const char *action) {
    mock_variant_u = server_id;
    mock_variant_reason = 2;
    mock_variant_action = action;
    pc_linux_on_signal(&mock_conn_tag, "org.freedesktop.Notifications",
                       "/org/freedesktop/Notifications",
                       "org.freedesktop.Notifications", member,
                       &mock_variant_tag, NULL);
}

static void test_sanitize(void) {
    const uint8_t input[] = {'A', 0, '<', '&', '>', 0xE2, 0x82, 0xAC, 0xFF};
    char *plain = pc_linux_sanitize(input, sizeof(input), 0, 0);
    char *escaped = pc_linux_sanitize(input, sizeof(input), 1, 1);
    assert(plain && escaped);
    assert(strcmp(plain, "A\xEF\xBF\xBD" "<&>" "\xE2\x82\xAC" "\xEF\xBF\xBD") == 0);
    assert(strcmp(escaped, "A\xEF\xBF\xBD" "&lt;&amp;&gt;" "\xE2\x82\xAC" "\xEF\xBF\xBD") == 0);
    free(plain);
    free(escaped);

    const uint8_t heading[] = {'a', '\n', 'b'};
    plain = pc_linux_sanitize(heading, sizeof(heading), 0, 0);
    escaped = pc_linux_sanitize(heading, sizeof(heading), 1, 1);
    assert(strcmp(plain, "a b") == 0);
    assert(strcmp(escaped, "a\nb") == 0);
    free(plain);
    free(escaped);

    const uint8_t bad[][4] = {
        {0xC0, 0x80, 0, 0},       /* overlong */
        {0xE0, 0x80, 0x80, 0},    /* overlong */
        {0xED, 0xA0, 0x80, 0},    /* surrogate */
        {0xF4, 0x90, 0x80, 0x80}, /* > U+10FFFF */
        {0xF0, 0x9F, 0x92, 0},    /* truncated 4-byte */
        {0xE2, 0x82, 0, 0}        /* truncated 3-byte */
    };
    const size_t lengths[] = {2, 3, 3, 4, 3, 2};
    for (size_t i = 0; i < sizeof(lengths) / sizeof(lengths[0]); ++i) {
        plain = pc_linux_sanitize(bad[i], lengths[i], 0, 0);
        assert(plain);
        /* Each invalid byte may be replaced; never emits a zero byte. */
        assert(strlen(plain) >= 3);
        assert(strchr(plain, '\0') == plain + strlen(plain));
        free(plain);
    }

    plain = pc_linux_sanitize(NULL, 0, 0, 0);
    assert(plain && plain[0] == 0);
    free(plain);
}

static void test_show_dispatch_and_sound(void) {
    reset_all();
    const uint8_t title[] = {'T', 'i', 0, 't', 'l', 'e'};
    const uint8_t body[] = {'<', 'b', '>', '&', '<', '/', 'b', '>'};
    assert(pc_notice_show(11, title, sizeof(title), body, sizeof(body), 0) == 1);
    PcLinuxTicket *ticket = &pc_linux_tickets[0];
    assert(ticket->stage == PC_TICKET_QUEUED);
    assert(ticket->host == 77 && ticket->ident == 11);
    assert(strcmp(ticket->summary, "Ti\xEF\xBF\xBD" "tle") == 0);
    assert(strcmp(ticket->body, "&lt;b&gt;&amp;&lt;/b&gt;") == 0);
    run_one_invoke();
    assert(mock_call_count == 1 && pc_linux_pending_ops == 1);
    assert(mock_actions_default_ok && mock_builder_type_ok);
    assert(mock_builder_add_count == 1);
    assert(strcmp(mock_last_app, "Poracode") == 0);
    assert(strcmp(mock_last_icon, "") == 0);
    assert(mock_last_timeout == -1);
    assert(strcmp(mock_last_summary, "Ti\xEF\xBF\xBD" "tle") == 0);
    assert(strcmp(mock_last_body, "&lt;b&gt;&amp;&lt;/b&gt;") == 0);
    deliver_reply(41);
    assert(ticket->stage == PC_TICKET_ACTIVE && ticket->server_id == 41);
    assert(pc_linux_pending_ops == 0);
    assert(mock_unref_count == 1);

    assert(pc_notice_show(12, (const uint8_t *)"x", 1, NULL, 0, 1) == 1);
    run_one_invoke();
    assert(mock_call_count == 2 && mock_builder_add_count == 0);
    assert(strcmp(mock_last_summary, "x") == 0 && strcmp(mock_last_body, "") == 0);
    deliver_reply(42);
    assert(pc_linux_tickets[1].stage == PC_TICKET_ACTIVE);
    assert(pc_linux_tickets[1].server_id == 42);
}

static void test_action_close_and_stale(void) {
    reset_all();
    assert(pc_notice_show(11, (const uint8_t *)"a", 1, (const uint8_t *)"b", 1, 0) == 1);
    run_one_invoke();
    deliver_reply(41);
    send_signal("ActionInvoked", 41, "other");
    assert(mock_complete_count == 0);
    send_signal("ActionInvoked", 41, "default");
    assert(mock_complete_count == 1);
    assert(mock_complete_host == 77 && mock_complete_ident == 11 && mock_complete_clicked == 1);
    assert(mock_send_count == 1 && strcmp(mock_last_method, "CloseNotification") == 0);
    assert(mock_last_u32 == 41);
    send_signal("NotificationClosed", 41, NULL);
    send_signal("ActionInvoked", 41, "default");
    assert(mock_complete_count == 1);

    assert(pc_notice_show(12, (const uint8_t *)"c", 1, (const uint8_t *)"d", 1, 1) == 1);
    run_one_invoke();
    deliver_reply(42);
    send_signal("NotificationClosed", 42, NULL);
    assert(mock_complete_count == 2);
    assert(mock_complete_ident == 12 && mock_complete_clicked == 0);
    send_signal("NotificationClosed", 42, NULL);
    send_signal("ActionInvoked", 42, "default");
    send_signal("NotificationClosed", 999, NULL);
    assert(mock_complete_count == 2);
}

static void test_close_cancels(void) {
    reset_all();
    assert(pc_notice_show(21, (const uint8_t *)"a", 1, (const uint8_t *)"b", 1, 0) == 1);
    run_one_invoke();
    deliver_reply(51);
    pc_notice_close(21);
    assert(pc_linux_tickets[0].stage == PC_TICKET_FREE);
    assert(mock_complete_count == 0);
    run_one_invoke();
    assert(mock_send_count == 1 && mock_last_u32 == 51);
    send_signal("ActionInvoked", 51, "default");
    assert(mock_complete_count == 0);
    pc_notice_close(21);
    assert(mock_invoke_head == mock_invoke_tail);

    /* Close while Notify is in flight: the late reply cancels the OS item. */
    reset_all();
    assert(pc_notice_show(22, (const uint8_t *)"a", 1, (const uint8_t *)"b", 1, 0) == 1);
    run_one_invoke();
    assert(mock_call_count == 1);
    pc_notice_close(22);
    deliver_reply(52);
    assert(mock_send_count == 1 && mock_last_u32 == 52);
    assert(mock_complete_count == 0);

    /* Close before dispatch: worker must not call Notify at all. */
    reset_all();
    assert(pc_notice_show(23, (const uint8_t *)"a", 1, (const uint8_t *)"b", 1, 0) == 1);
    pc_notice_close(23);
    run_one_invoke();
    assert(mock_call_count == 0 && mock_complete_count == 0);
}

static void test_failure_and_retention(void) {
    reset_all();
    assert(pc_notice_show(31, (const uint8_t *)"a", 1, (const uint8_t *)"b", 1, 0) == 1);
    run_one_invoke();
    deliver_failure();
    assert(mock_complete_count == 1 && mock_complete_clicked == 0);
    assert(mock_complete_ident == 31);
    assert(pc_linux_tickets[0].stage == PC_TICKET_FREE);

    reset_all();
    for (uint64_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
        assert(pc_notice_show(100 + i, (const uint8_t *)"t", 1, (const uint8_t *)"b", 1, 1) == 1);
    }
    assert(pc_notice_show(999, (const uint8_t *)"t", 1, (const uint8_t *)"b", 1, 1) == 0);
    assert(pc_notice_show(100, (const uint8_t *)"t", 1, (const uint8_t *)"b", 1, 1) == 0);
    assert(pc_notice_show(0, (const uint8_t *)"t", 1, (const uint8_t *)"b", 1, 1) == 0);
    for (size_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
        assert(pc_linux_tickets[i].stage == PC_TICKET_QUEUED);
    }
    assert(pc_notice_show(1000, (const uint8_t *)"t", (uint64_t)PC_LINUX_TEXT_MAX + 1, NULL, 0, 1) == 0);
    assert(pc_notice_show(1000, NULL, 1, NULL, 0, 1) == 0);

    reset_all();
    assert(pc_notice_show(41, (const uint8_t *)"a", 1, (const uint8_t *)"b", 1, 0) == 1);
    assert(pc_notice_show(42, (const uint8_t *)"c", 1, (const uint8_t *)"d", 1, 0) == 1);
    pc_linux_fail_queued();
    assert(pc_linux_bus_failed == 1);
    assert(mock_complete_count == 2);
    assert(mock_complete_host == 77 && mock_complete_ident == 42 && mock_complete_clicked == 0);
    assert(pc_linux_tickets[0].stage == PC_TICKET_FREE);
    assert(pc_linux_tickets[1].stage == PC_TICKET_FREE);
    assert(pc_notice_show(43, (const uint8_t *)"e", 1, (const uint8_t *)"f", 1, 0) == 0);
}

static void test_shutdown_and_worker_cleanup(void) {
    reset_all();
    assert(pc_notice_show(31, (const uint8_t *)"a", 1, (const uint8_t *)"b", 1, 0) == 1);
    run_one_invoke();
    deliver_reply(61);
    assert(pc_linux_tickets[0].stage == PC_TICKET_ACTIVE);
    pc_notice_shutdown();
    assert(!pc_linux_active && !pc_linux_thread_live);
    pc_notice_shutdown();
    send_signal("ActionInvoked", 61, "default");
    assert(mock_complete_count == 0);
    assert(pc_notice_show(32, (const uint8_t *)"a", 1, (const uint8_t *)"b", 1, 0) == 0);

    reset_all();
    pc_linux_action_sub = 5;
    pc_linux_closed_sub = 6;
    pc_linux_shutdown_ids[0] = 71;
    pc_linux_shutdown_count = 1;
    pc_linux_worker_shutdown(NULL);
    assert(mock_cancel_count == 1);
    assert(mock_unsubscribe_count == 2);
    assert(mock_send_count == 1 && strcmp(mock_last_method, "CloseNotification") == 0);
    assert(mock_last_u32 == 71);
    assert(mock_quit_count == 1);
    assert(mock_object_unref_count == 3); /* cancel, connection, close message */
    assert(pc_linux_conn == NULL && pc_linux_loop == NULL);
}

int main(void) {
    install_api();
    test_sanitize();
    reset_all();
    test_show_dispatch_and_sound();
    test_action_close_and_stale();
    test_close_cancels();
    test_failure_and_retention();
    test_shutdown_and_worker_cleanup();
    free(mock_last_app);
    free(mock_last_icon);
    free(mock_last_summary);
    free(mock_last_body);
    puts("notice_linux mocked tests passed");
    return 0;
}
