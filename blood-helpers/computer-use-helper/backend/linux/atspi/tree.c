#include "bus.h"
#include <math.h>
#include <string.h>

bool cu_root(CuTree *tree, bool hit, CuPoint pt, uint64_t token) {
    (void)pt;
    if (hit) return false;
    GDBusConnection *c = cu_access_bus();
    if (!c) return false;
    tree->context = c;
    return cu_add(tree, 0, cu_root_for_window(c, &tree->window, token));
}

static bool belongs(const CuTree *tree, const Accessible *node, uint64_t token) {
    Accessible *root = tree->items[0].object;
    Accessible *current = cu_ref(node->name, node->path);
    bool ok = false;
    for (int j = 0; j < 256 && current && !pc_cu_cancelled(token); ++j) {
        if (cu_same(current, root)) {
            ok = true;
            break;
        }
        GVariant *v = cu_property(tree->context, current, ACCESS, "Parent");
        Accessible *next = NULL;
        if (v && g_variant_is_of_type(v, G_VARIANT_TYPE("(so)"))) {
            const char *name, *path;
            g_variant_get(v, "(&s&o)", &name, &path);
            next = cu_ref(name, path);
        }
        if (v) g_variant_unref(v);
        if (next && cu_same(next, current)) {
            cu_release_object(next);
            break;
        }
        cu_release_object(current);
        current = next;
    }
    cu_release_object(current);
    return ok;
}

static uint32_t mapped(const char *action) {
    if (strstr(action, "toggle") || strstr(action, "check")) return CU_TOGGLE;
    if (strstr(action, "select")) return CU_SELECT;
    if (strstr(action, "collapse")) return CU_COLLAPSE;
    if (strstr(action, "expand")) return CU_EXPAND;
    if (strstr(action, "showmenu") || strstr(action, "context")) return CU_CONTEXT;
    if (strstr(action, "click") || strstr(action, "press") || strstr(action, "activate")) return CU_INVOKE;
    return 0;
}

static int actions(GDBusConnection *c, Accessible *node, uint32_t *mask, unsigned sought, uint64_t token) {
    GVariant *v = cu_action_call(c, node, ACTION, "GetActions", NULL, "(a(sss))", token,
                                 sought ? "list actions" : NULL);
    if (!v) return CU_ATSPI_ERROR;
    const char *name, *description, *binding;
    GVariantIter *it;
    g_variant_get(v, "(a(sss))", &it);
    int index = 0, selected = CU_ELEMENT_UNSUPPORTED;
    while (g_variant_iter_next(it, "(&s&s&s)", &name, &description, &binding)) {
        char *lower = g_ascii_strdown(name, -1);
        uint32_t code = mapped(lower);
        *mask |= code;
        if (sought && selected < 0 && (code == sought || (sought == CU_INVOKE && strstr(lower, "invoke"))))
            selected = index;
        g_free(lower);
        index++;
    }
    g_variant_iter_free(it);
    g_variant_unref(v);
    return selected;
}

static bool supports(GVariant *interfaces, const char *name) {
    if (!interfaces) return false;
    GVariantIter it;
    g_variant_iter_init(&it, interfaces);
    const char *key;
    while (g_variant_iter_next(&it, "&s", &key))
        if (!strcmp(key, name)) return true;
    return false;
}

static GVariant *get_interfaces(GDBusConnection *c, Accessible *node, uint64_t token) {
    GVariant *reply = cu_action_call(c, node, ACCESS, "GetInterfaces", NULL, "(as)", token,
                                     token ? "list interfaces" : NULL);
    if (!reply) return NULL;
    GVariant *interfaces = g_variant_get_child_value(reply, 0);
    g_variant_unref(reply);
    return interfaces;
}

static void text_field(GDBusConnection *c, Accessible *node, CuAttributes *out) {
    GVariant *count = cu_property(c, node, TEXT, "CharacterCount");
    if (!count) return;
    int length = g_variant_is_of_type(count, G_VARIANT_TYPE_INT32) ? g_variant_get_int32(count) : 0;
    g_variant_unref(count);
    if (length <= 0) return;
    GVariant *reply = cu_call(c, node, TEXT, "GetText", g_variant_new("(ii)", 0, MIN(2000, length)), "(s)");
    if (reply) {
        const char *value;
        g_variant_get(reply, "(&s)", &value);
        cu_field(out, 2, value);
        g_variant_unref(reply);
    }
}

static void enqueue(CuTree *tree, uint32_t index, Accessible *node, uint64_t token) {
    GVariant *children = cu_call(tree->context, node, ACCESS, "GetChildren", NULL, "(a(so))");
    if (!children) return;
    GVariantIter *it;
    const char *bus, *path;
    g_variant_get(children, "(a(so))", &it);
    while (!pc_cu_cancelled(token) && g_variant_iter_next(it, "(&s&o)", &bus, &path)) {
        Accessible *child = cu_ref(bus, path);
        if (child && !cu_add(tree, index, child)) break;
    }
    g_variant_iter_free(it);
    g_variant_unref(children);
}

bool cu_describe(CuTree *tree, uint32_t index, CuAttributes *a, bool live, uint64_t token) {
    GDBusConnection *c = tree->context;
    Accessible *node = tree->items[index].object;
    if (live && !belongs(tree, node, token)) return false;
    GVariant *interfaces = get_interfaces(c, node, 0);
    if (!interfaces) return false;
    uint32_t state = cu_state(c, node);
    char *role = cu_role(c, node);
    bool editable = supports(interfaces, EDIT);
    cu_field(a, 0, role);
    char *name = cu_string(c, node, ACCESS, "Name");
    char *id = cu_string(c, node, ACCESS, "AccessibleId");
    cu_field(a, 1, name);
    cu_field(a, 3, id);
    if (role && !strstr(role, "password")) {
        if (supports(interfaces, TEXT))
            text_field(c, node, a);
        else if (supports(interfaces, VALUE)) {
            char *value = cu_string(c, node, VALUE, "Text");
            cu_field(a, 2, value);
            g_free(value);
        }
    }
    g_free(role);
    g_free(name);
    g_free(id);
    if (supports(interfaces, ACTION)) actions(c, node, &a->info.actions, 0, token);
    if (editable || supports(interfaces, VALUE)) a->info.actions |= CU_SET_VALUE;
    CuRect r = {0};
    if (supports(interfaces, COMPONENT)) {
        a->info.actions |= CU_SCROLL;
        cu_extents(c, node, &r);
    }
    a->info.bounds = (CuRect){(int32_t)CLAMP((int64_t)r.x - tree->window.frame.x, INT32_MIN, INT32_MAX),
                              (int32_t)CLAMP((int64_t)r.y - tree->window.frame.y, INT32_MIN, INT32_MAX),
                              MAX(r.width, 0), MAX(r.height, 0)};
    a->info.flags = (editable ? CU_EDITABLE_TEXT : 0) |
                    (state & (STATE_ENABLED | STATE_SENSITIVE) ? 0 : CU_DISABLED) |
                    (state & STATE_FOCUSED ? CU_FOCUSED : 0) | (state & STATE_SHOWING ? 0 : CU_OFFSCREEN);
    g_variant_unref(interfaces);
    if (!live) enqueue(tree, index, node, token);
    return true;
}

static int32_t accepted(GVariant *reply) {
    if (!reply) return CU_ATSPI_ERROR;
    gboolean ok;
    g_variant_get(reply, "(b)", &ok);
    g_variant_unref(reply);
    return ok;
}

int32_t cu_apply(const CuTree *tree, uint32_t index, uint32_t action, const uint8_t *value, size_t length,
                 uint64_t token) {
    GDBusConnection *c = tree->context;
    Accessible *node = tree->items[index].object;
    if (!belongs(tree, node, token)) return -1;
    if (action == CU_SCROLL)
        return accepted(
            cu_action_call(c, node, COMPONENT, "ScrollTo", g_variant_new("(u)", 6u), "(b)", token, "scroll"));
    if (action == CU_SET_VALUE) {
        if (length && memchr(value, 0, length)) return 0;
        GVariant *interfaces = get_interfaces(c, node, token);
        if (!interfaces) return CU_ATSPI_ERROR;
        char *s = length ? g_strndup((const char *)value, length) : g_strdup("");
        int32_t success = 0;
        if (supports(interfaces, EDIT)) {
            success = accepted(cu_action_call(c, node, EDIT, "SetTextContents", g_variant_new("(s)", s),
                                              "(b)", token, "set text"));
        } else if (supports(interfaces, VALUE)) {
            double number;
            if (!cu_numeric_value(s, g_ascii_strtod, &number)) {
                success = CU_NON_NUMERIC;
            } else {
                GVariant *v = cu_action_call(
                    c, node, PROPERTIES, "Set",
                    g_variant_new("(ssv)", VALUE, "CurrentValue", g_variant_new_double(number)), "()", token,
                    "set numeric value");
                if (!v) {
                    success = CU_ATSPI_ERROR;
                } else {
                    g_variant_unref(v);
                    v = cu_property(c, node, VALUE, "CurrentValue");
                    success = v && g_variant_is_of_type(v, G_VARIANT_TYPE_DOUBLE) &&
                              g_variant_get_double(v) == number;
                    if (v) g_variant_unref(v);
                }
            }
        }
        g_variant_unref(interfaces);
        g_free(s);
        return success;
    }
    uint32_t mask = 0;
    int selected = actions(c, node, &mask, action == CU_CLICK ? CU_INVOKE : action, token);
    if (selected < 0) return selected;
    return accepted(cu_action_call(c, node, ACTION, "DoAction", g_variant_new("(i)", selected), "(b)", token,
                                   "perform action"));
}
