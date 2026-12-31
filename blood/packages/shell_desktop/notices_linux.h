/* Linux freedesktop notification adapter for the shared notice bridge.
 *
 * Loaded dynamically: only libc, pthread and libdl are linked. GIO/GLib are
 * resolved at runtime so no development headers or extra link libraries are
 * needed. All D-Bus work and all GMainContext dispatch run on one private
 * worker thread; the UI thread only edits the bounded ticket table and posts
 * work to that context. No GTK loop, idle timer or polling is used.
 */
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <pthread.h>
#include <dlfcn.h>

#define PC_LINUX_MAX_TICKETS 64u
#define PC_LINUX_TEXT_MAX 65536u

#define PC_LINUX_BUS_SESSION 2
#define PC_LINUX_PRIORITY_DEFAULT 0
#define PC_LINUX_PRIORITY_HIGH (-100)
#define PC_LINUX_MESSAGE_NO_REPLY_EXPECTED 1

#define PC_LINUX_SERVICE "org.freedesktop.Notifications"
#define PC_LINUX_PATH "/org/freedesktop/Notifications"
#define PC_LINUX_INTERFACE "org.freedesktop.Notifications"
#define PC_LINUX_APP_NAME "Poracode"

typedef int pc_gboolean;
typedef int pc_gint;
typedef unsigned int pc_guint;
typedef unsigned int pc_guint32;
typedef int pc_gint32;
typedef char pc_gchar;
typedef void *pc_gpointer;
typedef long pc_gssize;
typedef pc_gboolean (*pc_source_func)(pc_gpointer);
typedef void (*pc_destroy_func)(pc_gpointer);
typedef void (*pc_async_ready)(pc_gpointer source, pc_gpointer result, pc_gpointer data);
typedef void (*pc_signal_cb)(pc_gpointer connection, const pc_gchar *sender,
                             const pc_gchar *path, const pc_gchar *interface,
                             const pc_gchar *member, pc_gpointer parameters,
                             pc_gpointer data);

typedef struct {
    pc_gpointer (*main_context_new)(void);
    void (*main_context_unref)(pc_gpointer context);
    void (*main_context_push_thread_default)(pc_gpointer context);
    void (*main_context_pop_thread_default)(pc_gpointer context);
    void (*main_context_invoke_full)(pc_gpointer context, pc_gint priority,
                                     pc_source_func function, pc_gpointer data,
                                     pc_destroy_func notify);
    pc_gpointer (*main_loop_new)(pc_gpointer context, pc_gboolean running);
    void (*main_loop_run)(pc_gpointer loop);
    void (*main_loop_quit)(pc_gpointer loop);
    void (*main_loop_unref)(pc_gpointer loop);
    pc_gpointer (*idle_source_new)(void);
    void (*source_set_callback)(pc_gpointer source, pc_source_func function,
                                pc_gpointer data, pc_destroy_func notify);
    pc_guint (*source_attach)(pc_gpointer source, pc_gpointer context);
    void (*source_unref)(pc_gpointer source);

    pc_gpointer (*variant_new)(const pc_gchar *format, ...);
    pc_gpointer (*variant_new_strv)(const pc_gchar *const *strings, pc_gssize length);
    pc_gpointer (*variant_new_boolean)(pc_gboolean value);
    pc_gpointer (*variant_builder_new)(const void *type);
    void (*variant_builder_add)(pc_gpointer builder, const pc_gchar *format, ...);
    pc_gpointer (*variant_builder_end)(pc_gpointer builder);
    void (*variant_builder_unref)(pc_gpointer builder);
    void (*variant_get)(pc_gpointer value, const pc_gchar *format, ...);
    void (*variant_unref)(pc_gpointer value);

    void (*object_unref)(pc_gpointer object);
    void (*bus_get)(pc_gint bus_type, pc_gpointer cancellable,
                    pc_async_ready callback, pc_gpointer data);
    pc_gpointer (*bus_get_finish)(pc_gpointer result, pc_gpointer *error);
    void (*dbus_connection_call)(pc_gpointer connection,
                                 const pc_gchar *bus_name,
                                 const pc_gchar *object_path,
                                 const pc_gchar *interface_name,
                                 const pc_gchar *method_name,
                                 pc_gpointer parameters,
                                 const void *reply_type,
                                 pc_gint flags, pc_gint timeout_msec,
                                 pc_gpointer cancellable,
                                 pc_async_ready callback,
                                 pc_gpointer data);
    pc_gpointer (*dbus_connection_call_finish)(pc_gpointer connection,
                                               pc_gpointer result,
                                               pc_gpointer *error);
    pc_guint (*dbus_connection_signal_subscribe)(pc_gpointer connection,
                                                 const pc_gchar *sender,
                                                 const pc_gchar *interface_name,
                                                 const pc_gchar *member,
                                                 const pc_gchar *object_path,
                                                 const pc_gchar *arg0,
                                                 pc_gint flags,
                                                 pc_signal_cb callback,
                                                 pc_gpointer data,
                                                 pc_destroy_func notify);
    void (*dbus_connection_signal_unsubscribe)(pc_gpointer connection,
                                               pc_guint subscription);
    pc_gpointer (*dbus_message_new_method_call)(const pc_gchar *name,
                                                const pc_gchar *path,
                                                const pc_gchar *interface_name,
                                                const pc_gchar *method);
    void (*dbus_message_set_flags)(pc_gpointer message, pc_gint flags);
    void (*dbus_message_set_body)(pc_gpointer message, pc_gpointer body);
    pc_gboolean (*dbus_connection_send_message)(pc_gpointer connection,
                                                pc_gpointer message,
                                                pc_gint flags,
                                                pc_gpointer out_serial,
                                                pc_gpointer *error);
    pc_gpointer (*cancellable_new)(void);
    void (*cancellable_cancel)(pc_gpointer cancellable);
} PcLinuxApi;

static PcLinuxApi pc_linux_api;
static int pc_linux_api_state; /* 0 unloaded, 1 ready, -1 failed */

enum {
    PC_TICKET_FREE = 0,
    PC_TICKET_QUEUED = 1,
    PC_TICKET_INFLIGHT = 2,
    PC_TICKET_ACTIVE = 3
};

typedef struct {
    int stage;
    uint64_t host;
    uint64_t ident;
    uintptr_t token;
    pc_guint32 server_id;
    char *summary;
    char *body;
    int sound;
} PcLinuxTicket;

static pthread_mutex_t pc_linux_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t pc_linux_ready_cond = PTHREAD_COND_INITIALIZER;
static PcLinuxTicket pc_linux_tickets[PC_LINUX_MAX_TICKETS];
static uintptr_t pc_linux_next_token;

static int pc_linux_active;
static int pc_linux_shutting_down;
static int pc_linux_bus_failed;
static int pc_linux_worker_ready;
static int pc_linux_worker_failed;
static int pc_linux_thread_live;
static uint64_t pc_linux_host;
static pthread_t pc_linux_thread;
static pc_gpointer pc_linux_ctx;
static pc_guint32 pc_linux_shutdown_ids[PC_LINUX_MAX_TICKETS];
static size_t pc_linux_shutdown_count;

/* Worker-thread state. Only the worker touches these while its loop runs. */
static pc_gpointer pc_linux_loop;
static pc_gpointer pc_linux_conn;
static pc_gpointer pc_linux_cancel;
static pc_guint pc_linux_action_sub;
static pc_guint pc_linux_closed_sub;
static int pc_linux_pending_ops;
static int pc_linux_stopping;
static int pc_linux_finished;

static void pc_linux_clear_ticket_locked(PcLinuxTicket *ticket) {
    free(ticket->summary);
    free(ticket->body);
    memset(ticket, 0, sizeof(*ticket));
}

static PcLinuxTicket *pc_linux_find_token_locked(uintptr_t token) {
    for (size_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
        PcLinuxTicket *ticket = &pc_linux_tickets[i];
        if (ticket->stage != PC_TICKET_FREE && ticket->token == token) return ticket;
    }
    return NULL;
}

static PcLinuxTicket *pc_linux_find_ident_locked(uint64_t ident) {
    for (size_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
        PcLinuxTicket *ticket = &pc_linux_tickets[i];
        if (ticket->stage != PC_TICKET_FREE && ticket->ident == ident) return ticket;
    }
    return NULL;
}

static int pc_linux_session_bus_hint(void) {
    const char *address = getenv("DBUS_SESSION_BUS_ADDRESS");
    if (address && address[0]) return 1;
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    if (!runtime || !runtime[0]) return 0;
    char path[4096];
    size_t n = strlen(runtime);
    if (n + 5 >= sizeof(path)) return 1;
    memcpy(path, runtime, n);
    memcpy(path + n, "/bus", 5);
    return access(path, F_OK) == 0;
}

static int pc_linux_load_api(void) {
    if (pc_linux_api_state == 1) return 1;
    if (pc_linux_api_state == -1) return 0;
    void *glib = dlopen("libglib-2.0.so.0", RTLD_NOW | RTLD_LOCAL);
    void *gobject = dlopen("libgobject-2.0.so.0", RTLD_NOW | RTLD_LOCAL);
    void *gio = dlopen("libgio-2.0.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!glib || !gobject || !gio) {
        pc_linux_api_state = -1;
        return 0;
    }
    memset(&pc_linux_api, 0, sizeof(pc_linux_api));
#define PC_LINUX_LOAD(handle, field, symbol) do { \
        void *sym = dlsym((handle), (symbol)); \
        if (!sym || sizeof(sym) != sizeof(pc_linux_api.field)) { \
            pc_linux_api_state = -1; \
            return 0; \
        } \
        memcpy(&pc_linux_api.field, &sym, sizeof(sym)); \
    } while (0)
    PC_LINUX_LOAD(glib, main_context_new, "g_main_context_new");
    PC_LINUX_LOAD(glib, main_context_unref, "g_main_context_unref");
    PC_LINUX_LOAD(glib, main_context_push_thread_default, "g_main_context_push_thread_default");
    PC_LINUX_LOAD(glib, main_context_pop_thread_default, "g_main_context_pop_thread_default");
    PC_LINUX_LOAD(glib, main_context_invoke_full, "g_main_context_invoke_full");
    PC_LINUX_LOAD(glib, main_loop_new, "g_main_loop_new");
    PC_LINUX_LOAD(glib, main_loop_run, "g_main_loop_run");
    PC_LINUX_LOAD(glib, main_loop_quit, "g_main_loop_quit");
    PC_LINUX_LOAD(glib, main_loop_unref, "g_main_loop_unref");
    PC_LINUX_LOAD(glib, idle_source_new, "g_idle_source_new");
    PC_LINUX_LOAD(glib, source_set_callback, "g_source_set_callback");
    PC_LINUX_LOAD(glib, source_attach, "g_source_attach");
    PC_LINUX_LOAD(glib, source_unref, "g_source_unref");
    PC_LINUX_LOAD(glib, variant_new, "g_variant_new");
    PC_LINUX_LOAD(glib, variant_new_strv, "g_variant_new_strv");
    PC_LINUX_LOAD(glib, variant_new_boolean, "g_variant_new_boolean");
    PC_LINUX_LOAD(glib, variant_builder_new, "g_variant_builder_new");
    PC_LINUX_LOAD(glib, variant_builder_add, "g_variant_builder_add");
    PC_LINUX_LOAD(glib, variant_builder_end, "g_variant_builder_end");
    PC_LINUX_LOAD(glib, variant_builder_unref, "g_variant_builder_unref");
    PC_LINUX_LOAD(glib, variant_get, "g_variant_get");
    PC_LINUX_LOAD(glib, variant_unref, "g_variant_unref");
    PC_LINUX_LOAD(gobject, object_unref, "g_object_unref");
    PC_LINUX_LOAD(gio, bus_get, "g_bus_get");
    PC_LINUX_LOAD(gio, bus_get_finish, "g_bus_get_finish");
    PC_LINUX_LOAD(gio, dbus_connection_call, "g_dbus_connection_call");
    PC_LINUX_LOAD(gio, dbus_connection_call_finish, "g_dbus_connection_call_finish");
    PC_LINUX_LOAD(gio, dbus_connection_signal_subscribe, "g_dbus_connection_signal_subscribe");
    PC_LINUX_LOAD(gio, dbus_connection_signal_unsubscribe, "g_dbus_connection_signal_unsubscribe");
    PC_LINUX_LOAD(gio, dbus_message_new_method_call, "g_dbus_message_new_method_call");
    PC_LINUX_LOAD(gio, dbus_message_set_flags, "g_dbus_message_set_flags");
    PC_LINUX_LOAD(gio, dbus_message_set_body, "g_dbus_message_set_body");
    PC_LINUX_LOAD(gio, dbus_connection_send_message, "g_dbus_connection_send_message");
    PC_LINUX_LOAD(gio, cancellable_new, "g_cancellable_new");
    PC_LINUX_LOAD(gio, cancellable_cancel, "g_cancellable_cancel");
#undef PC_LINUX_LOAD
    pc_linux_api_state = 1;
    return 1;
}

/* Decode one strict UTF-8 scalar value. Returns 0 for any invalid sequence. */
static size_t pc_linux_utf8_decode(const uint8_t *s, size_t n, size_t i, uint32_t *cp) {
    uint8_t b = s[i];
    if (b < 0x80) {
        *cp = b;
        return 1;
    }
    if (b >= 0xC2 && b <= 0xDF) {
        if (n - i < 2) return 0;
        uint8_t c1 = s[i + 1];
        if ((c1 & 0xC0) != 0x80) return 0;
        *cp = ((uint32_t)(b & 0x1F) << 6) | (uint32_t)(c1 & 0x3F);
        return 2;
    }
    if (b >= 0xE0 && b <= 0xEF) {
        if (n - i < 3) return 0;
        uint8_t c1 = s[i + 1], c2 = s[i + 2];
        if ((c1 & 0xC0) != 0x80 || (c2 & 0xC0) != 0x80) return 0;
        if (b == 0xE0 && c1 < 0xA0) return 0;
        if (b == 0xED && c1 >= 0xA0) return 0;
        *cp = ((uint32_t)(b & 0x0F) << 12) | ((uint32_t)(c1 & 0x3F) << 6) |
              (uint32_t)(c2 & 0x3F);
        return 3;
    }
    if (b >= 0xF0 && b <= 0xF4) {
        if (n - i < 4) return 0;
        uint8_t c1 = s[i + 1], c2 = s[i + 2], c3 = s[i + 3];
        if ((c1 & 0xC0) != 0x80 || (c2 & 0xC0) != 0x80 || (c3 & 0xC0) != 0x80) return 0;
        if (b == 0xF0 && c1 < 0x90) return 0;
        if (b == 0xF4 && c1 >= 0x90) return 0;
        *cp = ((uint32_t)(b & 0x07) << 18) | ((uint32_t)(c1 & 0x3F) << 12) |
              ((uint32_t)(c2 & 0x3F) << 6) | (uint32_t)(c3 & 0x3F);
        return 4;
    }
    return 0;
}

/* Copy length-delimited bytes into a NUL-terminated display string.
 * Invalid UTF-8, NUL and non-display controls become U+FFFD. Headings do not
 * permit line breaks; bodies keep newlines. With markup set, the three HTML
 * metacharacters are escaped for body-markup-capable notification servers.
 */
static char *pc_linux_sanitize(const uint8_t *src, size_t len, int markup, int breaks) {
    static const uint8_t replacement[3] = {0xEF, 0xBF, 0xBD};
    if (len > PC_LINUX_TEXT_MAX) return NULL;
    size_t factor = markup ? 5u : 3u;
    if (len > (SIZE_MAX - 1u) / factor) return NULL;
    char *out = (char *)malloc(len * factor + 1u);
    if (!out) return NULL;
    size_t pos = 0, i = 0;
    while (i < len) {
        uint32_t cp = 0;
        size_t used = pc_linux_utf8_decode(src, len, i, &cp);
        if (!used) {
            memcpy(out + pos, replacement, 3);
            pos += 3;
            ++i;
            continue;
        }
        int replace = 0;
        if (cp == '\n') {
            if (breaks) {
                out[pos++] = '\n';
                i += used;
                continue;
            }
            out[pos++] = ' ';
            i += used;
            continue;
        }
        if (cp == '\t') {
            out[pos++] = ' ';
            i += used;
            continue;
        }
        if (cp == 0 || cp < 0x20 || cp == 0x7F || (cp >= 0x80 && cp <= 0x9F)) replace = 1;
        if (replace) {
            memcpy(out + pos, replacement, 3);
            pos += 3;
            i += used;
            continue;
        }
        if (markup && cp == '&') {
            memcpy(out + pos, "&amp;", 5);
            pos += 5;
        } else if (markup && cp == '<') {
            memcpy(out + pos, "&lt;", 4);
            pos += 4;
        } else if (markup && cp == '>') {
            memcpy(out + pos, "&gt;", 4);
            pos += 4;
        } else {
            memcpy(out + pos, src + i, used);
            pos += used;
        }
        i += used;
    }
    out[pos] = 0;
    return out;
}

static void pc_linux_send_close(pc_gpointer connection, pc_guint32 server_id) {
    if (!connection || !server_id) return;
    pc_gpointer message = pc_linux_api.dbus_message_new_method_call(
        PC_LINUX_SERVICE, PC_LINUX_PATH, PC_LINUX_INTERFACE, "CloseNotification");
    if (!message) return;
    pc_linux_api.dbus_message_set_flags(message, PC_LINUX_MESSAGE_NO_REPLY_EXPECTED);
    pc_gpointer body = pc_linux_api.variant_new("(u)", (pc_guint32)server_id);
    pc_linux_api.dbus_message_set_body(message, body);
    (void)pc_linux_api.dbus_connection_send_message(connection, message, 0, NULL, NULL);
    pc_linux_api.object_unref(message);
}

static void pc_linux_claim_server(uint32_t server_id, int clicked) {
    if (!server_id) return;
    uint64_t host = 0, ident = 0;
    pc_guint32 claimed = 0;
    int have = 0;
    pthread_mutex_lock(&pc_linux_lock);
    if (pc_linux_active && !pc_linux_shutting_down) {
        for (size_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
            PcLinuxTicket *ticket = &pc_linux_tickets[i];
            if (ticket->stage == PC_TICKET_ACTIVE && ticket->server_id == server_id) {
                host = ticket->host;
                ident = ticket->ident;
                claimed = ticket->server_id;
                pc_linux_clear_ticket_locked(ticket);
                have = 1;
                break;
            }
        }
    }
    pthread_mutex_unlock(&pc_linux_lock);
    if (!have) return;
    if (clicked && claimed) pc_linux_send_close(pc_linux_conn, claimed);
    pc_notice_complete(host, ident, clicked ? 1u : 0u);
}

static void pc_linux_on_signal(pc_gpointer connection, const pc_gchar *sender,
                               const pc_gchar *path, const pc_gchar *interface,
                               const pc_gchar *member, pc_gpointer parameters,
                               pc_gpointer data) {
    (void)connection; (void)sender; (void)path; (void)interface; (void)data;
    if (!parameters || !member) return;
    if (strcmp(member, "ActionInvoked") == 0) {
        pc_guint32 server_id = 0;
        const pc_gchar *action = NULL;
        pc_linux_api.variant_get(parameters, "(u&s)", &server_id, &action);
        if (action && strcmp(action, "default") == 0) pc_linux_claim_server(server_id, 1);
    } else if (strcmp(member, "NotificationClosed") == 0) {
        pc_guint32 server_id = 0, reason = 0;
        pc_linux_api.variant_get(parameters, "(uu)", &server_id, &reason);
        (void)reason;
        pc_linux_claim_server(server_id, 0);
    }
}

static void pc_linux_finish_token(uintptr_t token, uint32_t clicked) {
    uint64_t host = 0, ident = 0;
    int have = 0;
    pthread_mutex_lock(&pc_linux_lock);
    if (pc_linux_active && !pc_linux_shutting_down) {
        PcLinuxTicket *ticket = pc_linux_find_token_locked(token);
        if (ticket) {
            host = ticket->host;
            ident = ticket->ident;
            pc_linux_clear_ticket_locked(ticket);
            have = 1;
        }
    }
    pthread_mutex_unlock(&pc_linux_lock);
    if (have) pc_notice_complete(host, ident, clicked ? 1u : 0u);
}

static void pc_linux_fail_queued(void) {
    uint64_t hosts[PC_LINUX_MAX_TICKETS];
    uint64_t idents[PC_LINUX_MAX_TICKETS];
    size_t count = 0;
    pthread_mutex_lock(&pc_linux_lock);
    if (!pc_linux_active || pc_linux_shutting_down) {
        pthread_mutex_unlock(&pc_linux_lock);
        return;
    }
    pc_linux_bus_failed = 1;
    for (size_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
        PcLinuxTicket *ticket = &pc_linux_tickets[i];
        if (ticket->stage == PC_TICKET_QUEUED) {
            hosts[count] = ticket->host;
            idents[count] = ticket->ident;
            ++count;
            pc_linux_clear_ticket_locked(ticket);
        }
    }
    pthread_mutex_unlock(&pc_linux_lock);
    for (size_t i = 0; i < count; ++i) {
        int still = 0;
        pthread_mutex_lock(&pc_linux_lock);
        still = pc_linux_active && !pc_linux_shutting_down;
        pthread_mutex_unlock(&pc_linux_lock);
        if (still) pc_notice_complete(hosts[i], idents[i], 0u);
    }
}

static void pc_linux_worker_finalize(void) {
    if (pc_linux_finished) return;
    pc_linux_finished = 1;
    if (pc_linux_cancel) {
        pc_linux_api.object_unref(pc_linux_cancel);
        pc_linux_cancel = NULL;
    }
    if (pc_linux_conn) {
        pc_linux_api.object_unref(pc_linux_conn);
        pc_linux_conn = NULL;
    }
    if (pc_linux_loop) {
        pc_gpointer loop = pc_linux_loop;
        pc_linux_loop = NULL;
        pc_linux_api.main_loop_quit(loop);
    }
}

static void pc_linux_maybe_finish(void) {
    if (pc_linux_stopping && pc_linux_pending_ops == 0) pc_linux_worker_finalize();
}

static void pc_linux_notify_done(pc_gpointer source, pc_gpointer result, pc_gpointer data);

static void pc_linux_start_notify(uintptr_t token) {
    pc_gpointer conn = pc_linux_conn;
    if (!conn) {
        if (pc_linux_bus_failed) pc_linux_finish_token(token, 0u);
        return;
    }
    char *summary = NULL, *body = NULL;
    int sound = 0;
    pthread_mutex_lock(&pc_linux_lock);
    if (!pc_linux_active || pc_linux_shutting_down) {
        pthread_mutex_unlock(&pc_linux_lock);
        return;
    }
    PcLinuxTicket *ticket = pc_linux_find_token_locked(token);
    if (!ticket || ticket->stage != PC_TICKET_QUEUED) {
        pthread_mutex_unlock(&pc_linux_lock);
        return;
    }
    summary = ticket->summary;
    body = ticket->body;
    ticket->summary = NULL;
    ticket->body = NULL;
    sound = ticket->sound;
    ticket->stage = PC_TICKET_INFLIGHT;
    pthread_mutex_unlock(&pc_linux_lock);

    static const pc_gchar *const actions[] = {"default", "Open", NULL};
    pc_gpointer action_v = pc_linux_api.variant_new_strv(actions, (pc_gssize)-1);
    pc_gpointer builder = pc_linux_api.variant_builder_new((const void *)"a{sv}");
    if (!sound) {
        pc_linux_api.variant_builder_add(builder, "{sv}", "suppress-sound",
                                         pc_linux_api.variant_new_boolean(1));
    }
    pc_gpointer hints = pc_linux_api.variant_builder_end(builder);
    pc_linux_api.variant_builder_unref(builder);
    pc_gpointer params = pc_linux_api.variant_new(
        "(susss@as@a{sv}i)", PC_LINUX_APP_NAME, (pc_guint32)0, "", summary, body,
        action_v, hints, (pc_gint32)-1);
    free(summary);
    free(body);

    int submit = 0;
    pthread_mutex_lock(&pc_linux_lock);
    if (pc_linux_active && !pc_linux_shutting_down && pc_linux_conn) {
        ticket = pc_linux_find_token_locked(token);
        if (ticket && ticket->stage == PC_TICKET_INFLIGHT) {
            ++pc_linux_pending_ops;
            pc_linux_api.dbus_connection_call(
                conn, PC_LINUX_SERVICE, PC_LINUX_PATH, PC_LINUX_INTERFACE, "Notify",
                params, (const void *)"(u)", 0, -1, pc_linux_cancel,
                pc_linux_notify_done, (pc_gpointer)token);
            submit = 1;
        }
    }
    pthread_mutex_unlock(&pc_linux_lock);
    if (!submit) pc_linux_api.variant_unref(params);
}

static pc_gboolean pc_linux_show_invoked(pc_gpointer data) {
    pc_linux_start_notify((uintptr_t)data);
    return 0;
}

static void pc_linux_notify_done(pc_gpointer source, pc_gpointer result, pc_gpointer data) {
    --pc_linux_pending_ops;
    uintptr_t token = (uintptr_t)data;
    pc_gpointer reply = pc_linux_api.dbus_connection_call_finish(source, result, NULL);
    if (!reply) {
        pc_linux_finish_token(token, 0u);
        pc_linux_maybe_finish();
        return;
    }
    pc_guint32 server_id = 0;
    pc_linux_api.variant_get(reply, "(u)", &server_id);
    pc_linux_api.variant_unref(reply);
    if (!server_id) {
        pc_linux_finish_token(token, 0u);
        pc_linux_maybe_finish();
        return;
    }
    int active = 0;
    pthread_mutex_lock(&pc_linux_lock);
    if (pc_linux_active && !pc_linux_shutting_down) {
        PcLinuxTicket *ticket = pc_linux_find_token_locked(token);
        if (ticket && ticket->stage == PC_TICKET_INFLIGHT) {
            ticket->server_id = server_id;
            ticket->stage = PC_TICKET_ACTIVE;
            active = 1;
        }
    }
    pthread_mutex_unlock(&pc_linux_lock);
    if (!active) pc_linux_send_close(pc_linux_conn, server_id);
    pc_linux_maybe_finish();
}

static pc_gboolean pc_linux_close_invoked(pc_gpointer data) {
    pc_guint32 server_id = (pc_guint32)(uintptr_t)data;
    if (!pc_linux_stopping && pc_linux_conn) pc_linux_send_close(pc_linux_conn, server_id);
    return 0;
}

static pc_gboolean pc_linux_worker_shutdown(pc_gpointer data) {
    (void)data;
    pc_linux_stopping = 1;
    if (pc_linux_cancel) pc_linux_api.cancellable_cancel(pc_linux_cancel);
    if (pc_linux_conn) {
        if (pc_linux_action_sub) {
            pc_linux_api.dbus_connection_signal_unsubscribe(pc_linux_conn, pc_linux_action_sub);
            pc_linux_action_sub = 0;
        }
        if (pc_linux_closed_sub) {
            pc_linux_api.dbus_connection_signal_unsubscribe(pc_linux_conn, pc_linux_closed_sub);
            pc_linux_closed_sub = 0;
        }
        for (size_t i = 0; i < pc_linux_shutdown_count; ++i) {
            pc_linux_send_close(pc_linux_conn, pc_linux_shutdown_ids[i]);
        }
        pc_linux_shutdown_count = 0;
    }
    pc_linux_maybe_finish();
    return 0;
}

static void pc_linux_bus_ready(pc_gpointer source, pc_gpointer result, pc_gpointer data) {
    (void)source; (void)data;
    --pc_linux_pending_ops;
    pc_gpointer conn = pc_linux_api.bus_get_finish(result, NULL);
    int stopping = 0;
    pthread_mutex_lock(&pc_linux_lock);
    stopping = pc_linux_stopping || pc_linux_shutting_down || !pc_linux_active;
    pthread_mutex_unlock(&pc_linux_lock);
    if (stopping) {
        if (conn) pc_linux_api.object_unref(conn);
        pc_linux_maybe_finish();
        return;
    }
    if (!conn) {
        pc_linux_fail_queued();
        pc_linux_maybe_finish();
        return;
    }
    pc_linux_conn = conn;
    pc_linux_action_sub = pc_linux_api.dbus_connection_signal_subscribe(
        conn, PC_LINUX_SERVICE, PC_LINUX_INTERFACE, "ActionInvoked",
        PC_LINUX_PATH, NULL, 0, pc_linux_on_signal, NULL, NULL);
    pc_linux_closed_sub = pc_linux_api.dbus_connection_signal_subscribe(
        conn, PC_LINUX_SERVICE, PC_LINUX_INTERFACE, "NotificationClosed",
        PC_LINUX_PATH, NULL, 0, pc_linux_on_signal, NULL, NULL);

    uintptr_t tokens[PC_LINUX_MAX_TICKETS];
    size_t count = 0;
    pthread_mutex_lock(&pc_linux_lock);
    for (size_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
        PcLinuxTicket *ticket = &pc_linux_tickets[i];
        if (ticket->stage == PC_TICKET_QUEUED) tokens[count++] = ticket->token;
    }
    pthread_mutex_unlock(&pc_linux_lock);
    for (size_t i = 0; i < count; ++i) pc_linux_start_notify(tokens[i]);
    pc_linux_maybe_finish();
}

static void pc_linux_begin_bus(void) {
    pc_gpointer cancel = pc_linux_api.cancellable_new();
    if (!cancel) {
        pthread_mutex_lock(&pc_linux_lock);
        if (pc_linux_active && !pc_linux_shutting_down) pc_linux_bus_failed = 1;
        pthread_mutex_unlock(&pc_linux_lock);
        return;
    }
    pc_linux_cancel = cancel;
    ++pc_linux_pending_ops;
    pc_linux_api.bus_get(PC_LINUX_BUS_SESSION, cancel, pc_linux_bus_ready, NULL);
}

static pc_gboolean pc_linux_worker_started(pc_gpointer data) {
    (void)data;
    int connect = 0;
    pthread_mutex_lock(&pc_linux_lock);
    pc_linux_worker_ready = 1;
    connect = pc_linux_active && !pc_linux_shutting_down;
    pthread_cond_broadcast(&pc_linux_ready_cond);
    pthread_mutex_unlock(&pc_linux_lock);
    if (connect) pc_linux_begin_bus();
    return 0;
}

static void *pc_linux_worker(pc_gpointer unused) {
    (void)unused;
    pc_gpointer ctx = pc_linux_api.main_context_new();
    pc_gpointer loop = ctx ? pc_linux_api.main_loop_new(ctx, 0) : NULL;
    if (!ctx || !loop) {
        if (loop) pc_linux_api.main_loop_unref(loop);
        if (ctx) pc_linux_api.main_context_unref(ctx);
        pthread_mutex_lock(&pc_linux_lock);
        pc_linux_worker_failed = 1;
        pthread_cond_broadcast(&pc_linux_ready_cond);
        pthread_mutex_unlock(&pc_linux_lock);
        return NULL;
    }
    pc_linux_api.main_context_push_thread_default(ctx);
    pthread_mutex_lock(&pc_linux_lock);
    pc_linux_ctx = ctx;
    pc_linux_loop = loop;
    pthread_mutex_unlock(&pc_linux_lock);

    pc_gpointer source = pc_linux_api.idle_source_new();
    pc_guint attached = 0;
    if (source) {
        pc_linux_api.source_set_callback(source, pc_linux_worker_started, NULL, NULL);
        attached = pc_linux_api.source_attach(source, ctx);
        pc_linux_api.source_unref(source);
    }
    if (!attached) {
        pthread_mutex_lock(&pc_linux_lock);
        pc_linux_ctx = NULL;
        pc_linux_loop = NULL;
        pc_linux_worker_failed = 1;
        pthread_cond_broadcast(&pc_linux_ready_cond);
        pthread_mutex_unlock(&pc_linux_lock);
        pc_linux_api.main_context_pop_thread_default(ctx);
        pc_linux_api.main_loop_unref(loop);
        pc_linux_api.main_context_unref(ctx);
        return NULL;
    }
    pc_linux_api.main_loop_run(loop);
    pc_linux_api.main_context_pop_thread_default(ctx);
    pc_linux_api.main_loop_unref(loop);
    pc_linux_api.main_context_unref(ctx);
    return NULL;
}

uint32_t pc_notice_setup(uint64_t host) {
    if (!pc_linux_load_api()) return 0;
    if (!pc_linux_session_bus_hint()) return 0;
    pthread_mutex_lock(&pc_linux_lock);
    if (pc_linux_active) {
        int ok = pc_linux_host == host && !pc_linux_bus_failed && !pc_linux_shutting_down;
        pthread_mutex_unlock(&pc_linux_lock);
        return ok ? 1u : 0u;
    }
    pc_linux_active = 1;
    pc_linux_shutting_down = 0;
    pc_linux_bus_failed = 0;
    pc_linux_worker_ready = 0;
    pc_linux_worker_failed = 0;
    pc_linux_host = host;
    pc_linux_ctx = NULL;
    pc_linux_thread_live = 0;
    pc_linux_shutdown_count = 0;
    pc_linux_loop = NULL;
    pc_linux_conn = NULL;
    pc_linux_cancel = NULL;
    pc_linux_action_sub = 0;
    pc_linux_closed_sub = 0;
    pc_linux_pending_ops = 0;
    pc_linux_stopping = 0;
    pc_linux_finished = 0;
    for (size_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
        pc_linux_clear_ticket_locked(&pc_linux_tickets[i]);
    }
    pthread_t thread;
    if (pthread_create(&thread, NULL, pc_linux_worker, NULL) != 0) {
        pc_linux_active = 0;
        pc_linux_host = 0;
        pthread_mutex_unlock(&pc_linux_lock);
        return 0;
    }
    pc_linux_thread = thread;
    pc_linux_thread_live = 1;
    while (!pc_linux_worker_ready && !pc_linux_worker_failed) {
        pthread_cond_wait(&pc_linux_ready_cond, &pc_linux_lock);
    }
    int ok = pc_linux_worker_ready && !pc_linux_worker_failed &&
             pc_linux_active && !pc_linux_shutting_down;
    if (ok) {
        pthread_mutex_unlock(&pc_linux_lock);
        return 1u;
    }
    pc_linux_active = 0;
    pthread_mutex_unlock(&pc_linux_lock);
    pthread_join(thread, NULL);
    pthread_mutex_lock(&pc_linux_lock);
    pc_linux_thread_live = 0;
    pc_linux_worker_ready = 0;
    pc_linux_worker_failed = 0;
    pc_linux_host = 0;
    pc_linux_ctx = NULL;
    pc_linux_shutting_down = 0;
    pthread_mutex_unlock(&pc_linux_lock);
    return 0;
}

uint32_t pc_notice_show(uint64_t ident, const uint8_t *title, uint64_t title_len,
                        const uint8_t *body, uint64_t body_len, uint32_t sound) {
    if (!ident || pc_linux_api_state != 1) return 0;
    if ((title_len && !title) || (body_len && !body)) return 0;
    if (title_len > PC_LINUX_TEXT_MAX || body_len > PC_LINUX_TEXT_MAX) return 0;
    pthread_mutex_lock(&pc_linux_lock);
    int available = pc_linux_active && !pc_linux_shutting_down && !pc_linux_bus_failed;
    pthread_mutex_unlock(&pc_linux_lock);
    if (!available) return 0;

    char *summary = pc_linux_sanitize(title, (size_t)title_len, 0, 0);
    char *display_body = pc_linux_sanitize(body, (size_t)body_len, 1, 1);
    if (!summary || !display_body) {
        free(summary);
        free(display_body);
        return 0;
    }

    pthread_mutex_lock(&pc_linux_lock);
    if (!pc_linux_active || pc_linux_shutting_down || pc_linux_bus_failed ||
        !pc_linux_ctx || pc_linux_find_ident_locked(ident)) {
        pthread_mutex_unlock(&pc_linux_lock);
        free(summary);
        free(display_body);
        return 0;
    }
    PcLinuxTicket *slot = NULL;
    for (size_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
        if (pc_linux_tickets[i].stage == PC_TICKET_FREE) {
            slot = &pc_linux_tickets[i];
            break;
        }
    }
    if (!slot) {
        pthread_mutex_unlock(&pc_linux_lock);
        free(summary);
        free(display_body);
        return 0;
    }
    ++pc_linux_next_token;
    if (!pc_linux_next_token) ++pc_linux_next_token;
    slot->stage = PC_TICKET_QUEUED;
    slot->host = pc_linux_host;
    slot->ident = ident;
    slot->token = pc_linux_next_token;
    slot->server_id = 0;
    slot->summary = summary;
    slot->body = display_body;
    slot->sound = sound ? 1 : 0;
    uintptr_t token = slot->token;
    pc_gpointer ctx = pc_linux_ctx;
    pthread_mutex_unlock(&pc_linux_lock);

    pc_linux_api.main_context_invoke_full(
        ctx, PC_LINUX_PRIORITY_DEFAULT, pc_linux_show_invoked, (pc_gpointer)token, NULL);
    return 1u;
}

void pc_notice_close(uint64_t ident) {
    if (!ident) return;
    pc_guint32 server_id = 0;
    int have = 0;
    pc_gpointer ctx = NULL;
    pthread_mutex_lock(&pc_linux_lock);
    if (pc_linux_active && !pc_linux_shutting_down) {
        PcLinuxTicket *ticket = pc_linux_find_ident_locked(ident);
        if (ticket) {
            if (ticket->stage == PC_TICKET_ACTIVE && ticket->server_id) {
                server_id = ticket->server_id;
            }
            pc_linux_clear_ticket_locked(ticket);
            have = 1;
        }
        ctx = pc_linux_ctx;
    }
    pthread_mutex_unlock(&pc_linux_lock);
    if (have && server_id && ctx) {
        pc_linux_api.main_context_invoke_full(
            ctx, PC_LINUX_PRIORITY_DEFAULT, pc_linux_close_invoked,
            (pc_gpointer)(uintptr_t)server_id, NULL);
    }
}

void pc_notice_shutdown(void) {
    pc_gpointer ctx = NULL;
    pthread_t thread;
    int live = 0;
    pthread_mutex_lock(&pc_linux_lock);
    if (!pc_linux_active && !pc_linux_thread_live) {
        pthread_mutex_unlock(&pc_linux_lock);
        return;
    }
    pc_linux_shutting_down = 1;
    pc_linux_active = 0;
    pc_linux_shutdown_count = 0;
    for (size_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
        PcLinuxTicket *ticket = &pc_linux_tickets[i];
        if (ticket->stage == PC_TICKET_ACTIVE && ticket->server_id &&
            pc_linux_shutdown_count < PC_LINUX_MAX_TICKETS) {
            pc_linux_shutdown_ids[pc_linux_shutdown_count++] = ticket->server_id;
        }
        pc_linux_clear_ticket_locked(ticket);
    }
    ctx = pc_linux_ctx;
    live = pc_linux_thread_live;
    thread = pc_linux_thread;
    pthread_mutex_unlock(&pc_linux_lock);

    if (live && ctx) {
        pc_linux_api.main_context_invoke_full(
            ctx, PC_LINUX_PRIORITY_HIGH, pc_linux_worker_shutdown, NULL, NULL);
    }
    if (live) pthread_join(thread, NULL);

    pthread_mutex_lock(&pc_linux_lock);
    pc_linux_active = 0;
    pc_linux_shutting_down = 0;
    pc_linux_bus_failed = 0;
    pc_linux_worker_ready = 0;
    pc_linux_worker_failed = 0;
    pc_linux_host = 0;
    pc_linux_ctx = NULL;
    pc_linux_thread_live = 0;
    pc_linux_shutdown_count = 0;
    for (size_t i = 0; i < PC_LINUX_MAX_TICKETS; ++i) {
        pc_linux_clear_ticket_locked(&pc_linux_tickets[i]);
    }
    pthread_mutex_unlock(&pc_linux_lock);
}
