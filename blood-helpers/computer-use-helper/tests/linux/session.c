// Hosted, disposable process. The AT-SPI peer is synthetic and the portal
// is pointed at a missing private socket. Never contact a desktop service.
#include "../../backend/linux/atspi/bus.h"
#include "../../backend/linux/portal/request.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

extern uint64_t pc_cu_token(void);
extern void pc_cu_release(uint64_t);
extern uint64_t pc_cu_diagnostic(uint64_t, uint8_t *, size_t);

static double number;
static int assignments;
static bool offline;

static GVariant *peer(GDBusConnection *bus, const char *name, const char *path, const char *iface,
                      const char *method, GVariant *parameters, const GVariantType *type,
                      GDBusCallFlags flags, int timeout, GCancellable *cancel, GError **error) {
    (void)bus;
    (void)name;
    (void)path;
    (void)iface;
    (void)type;
    (void)flags;
    (void)timeout;
    (void)cancel;
    GVariant *answer = NULL;
    if (offline) {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_TIMED_OUT, "offline");
    } else if (!strcmp(method, "GetInterfaces")) {
        const char *items[] = {VALUE};
        answer = g_variant_new("(@as)", g_variant_new_strv(items, 1));
    } else if (!strcmp(method, "Set")) {
        GVariant *value;
        const char *owner, *key;
        g_variant_get(parameters, "(&s&sv)", &owner, &key, &value);
        assert(!strcmp(owner, VALUE) && !strcmp(key, "CurrentValue"));
        number = g_variant_get_double(value);
        g_variant_unref(value);
        ++assignments;
        answer = g_variant_new("()");
    } else if (!strcmp(method, "Get")) {
        answer = g_variant_new("(v)", g_variant_new_double(number));
    } else {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_TIMED_OUT, "offline");
    }
    if (parameters) g_variant_unref(g_variant_ref_sink(parameters));
    return answer ? g_variant_ref_sink(answer) : NULL;
}

#define g_dbus_connection_call_sync peer
#include "../../backend/linux/atspi/bus.c"
#undef g_dbus_connection_call_sync

const char *cu_directory(void) { return "state"; }
uint32_t cu_keysym(uint32_t token) {
    (void)token;
    abort();
}
int cu_atspi_focus(const CuWindow *w, uint64_t token, CuReport *out, CuRect *frame) {
    (void)w;
    (void)token;
    (void)out;
    (void)frame;
    abort();
}
Accessible *cu_root_for_window(GDBusConnection *bus, const CuWindow *w, uint64_t token) {
    (void)bus;
    (void)w;
    (void)token;
    abort();
}

static void restore_fixture(void) {
    const char file[] = "state/wayland-portal-session.json";
    assert(mkdir("state", 0700) == 0);
    assert(!cu_restore_token());
    const char previous[] = "{\"schemaVersion\":1,\"restoreToken\":\"fixture-v1\"}";
    assert(g_file_set_contents(file, previous, -1, NULL));
    char *value = cu_restore_token();
    assert(value && !strcmp(value, "fixture-v1"));
    g_free(value);
    cu_store_token("fixture-replacement");
    value = cu_restore_token();
    assert(value && !strcmp(value, "fixture-replacement"));
    g_free(value);
    struct stat s;
    assert(!stat(file, &s) && S_ISREG(s.st_mode) && (s.st_mode & 0777) == 0600);
    const char *invalid[] = {"{\"schemaVersion\":2,\"restoreToken\":\"future\"}", "{broken",
                             "{\"schemaVersion\":1,\"restoreToken\":\"prefix\\u0000suffix\"}"};
    for (size_t i = 0; i < G_N_ELEMENTS(invalid); ++i) {
        assert(g_file_set_contents(file, invalid[i], -1, NULL));
        assert(!cu_restore_token());
        cu_store_token("must-not-overwrite");
        char *bytes = NULL;
        assert(g_file_get_contents(file, &bytes, NULL, NULL));
        assert(!strcmp(bytes, invalid[i]));
        g_free(bytes);
    }
}

static void accessibility(uint64_t token) {
    Accessible node = {":1.101", "/fixture"};
    CuHandle root = {.object = &node, .parent = UINT32_MAX};
    CuTree tree = {.count = 1, .items = &root};
    const char *invalid[] = {" 5", "0x10", "0x1p3", "5 ", "", "nan(1)"};
    for (size_t i = 0; i < G_N_ELEMENTS(invalid); ++i) {
        assert(cu_apply(&tree, 0, CU_SET_VALUE, (const uint8_t *)invalid[i], strlen(invalid[i]), token) ==
               CU_NON_NUMERIC);
        assert(!assignments);
    }
    assert(cu_apply(&tree, 0, CU_SET_VALUE, (const uint8_t *)"-1.5e2", 6, token) == 1);
    assert(assignments == 1 && number == -150);
    offline = true;
    assert(cu_apply(&tree, 0, CU_SET_VALUE, (const uint8_t *)"1", 1, token) == CU_ATSPI_ERROR);
    assert(assignments == 1);
    assert(cu_apply(&tree, 0, CU_SCROLL, NULL, 0, token) == CU_ATSPI_ERROR);
    char message[4097] = {0};
    assert(pc_cu_diagnostic(token, (uint8_t *)message, sizeof(message)));
    assert(!strcmp(message, "AT-SPI scroll: offline"));
}

int main(void) {
    assert(g_setenv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/nonexistent/cu-fixture-no-bus", TRUE));
    restore_fixture();
    uint64_t token = pc_cu_token();
    assert(token);
    accessibility(token);
    CuGesture gesture = {.kind = CU_PRESS};
    CuReport out = {0};
    assert(cu_portal_input(&gesture, NULL, 0, NULL, 0, NULL, 0, token, &out) == CU_BACKGROUND);
    gesture.foreground = 1;
    assert(cu_portal_input(&gesture, NULL, 0, NULL, 0, NULL, 0, token, &out) == CU_PERMISSION);
    char message[4097] = {0};
    assert(pc_cu_diagnostic(token, (uint8_t *)message, sizeof(message)));
    assert(g_str_has_prefix(message, "Wayland portal could not connect to the session bus: "));
    pc_cu_release(token);
    pc_cu_release(token);
    puts("AT-SPI assignments, portal errors and v1 session compatibility passed");
    return 0;
}
