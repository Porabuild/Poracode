#include "tree.h"
#include <stdlib.h>
#include <string.h>
#include <stdatomic.h>

typedef struct {
    CuTree tree;
    atomic_uint refs;
} OwnedTree;

static char *copy_bytes(const uint8_t *s, size_t n) {
    if (n > 1024 * 1024) return NULL;
    char *p = malloc(n + 1);
    if (!p) return NULL;
    if (n) memcpy(p, s, n);
    p[n] = 0;
    return p;
}

void cu_field(CuAttributes *a, int field, const char *s) {
    if (s && *s && field >= 0 && field < 4) {
        free(a->fields[field]);
        a->fields[field] = copy_bytes((const uint8_t *)s, strlen(s));
    }
}

bool cu_add(CuTree *tree, uint32_t parent, void *object) {
    if (!object) return false;
    bool root = tree->count == 0;
    if (tree->count == tree->limit ||
        (!root && (parent >= tree->count || tree->items[parent].depth >= 128))) {
        tree->truncated = true;
        cu_release_object(object);
        return false;
    }
    if (!root) {
        for (uint32_t at = parent; at != UINT32_MAX; at = tree->items[at].parent) {
            if (cu_same(tree->items[at].object, object)) {
                cu_release_object(object);
                return true; // cycle: suppress this edge, still visit its siblings
            }
        }
    }
    tree->items[tree->count++] =
        (CuHandle){object, root ? UINT32_MAX : parent, root ? 0 : tree->items[parent].depth + 1};
    return true;
}

void pc_cu_tree_release(uint64_t handle) {
    OwnedTree *owner = (OwnedTree *)(uintptr_t)handle;
    if (!owner || atomic_fetch_sub(&owner->refs, 1) != 1) return;
    CuTree *tree = &owner->tree;
    for (uint32_t i = 0; i < tree->count; i++) cu_release_object(tree->items[i].object);
    if (tree->context) cu_release_context(tree->context);
    free(tree->items);
    free(tree->title);
    free(owner);
}

void pc_cu_tree_retain(uint64_t handle) {
    OwnedTree *owner = (OwnedTree *)(uintptr_t)handle;
    if (owner) atomic_fetch_add(&owner->refs, 1);
}

uint64_t pc_cu_tree_open(const CuWindow *window, const uint8_t *title, size_t length, uint32_t limit,
                         int32_t hit, const CuPoint *pt, uint64_t token) {
    if (!limit || limit > 20000 || pc_cu_cancelled(token)) return 0;
    OwnedTree *owner = calloc(1, sizeof(*owner));
    if (!owner) return 0;
    CuTree *tree = &owner->tree;
    atomic_init(&owner->refs, 1);
    tree->title = copy_bytes(title, length);
    tree->items = calloc(limit, sizeof(CuHandle));
    tree->limit = limit;
    tree->window = *window;
    if (!tree->title || !tree->items || !cu_root(tree, hit != 0, *pt, token) || !tree->count) {
        pc_cu_tree_release((uintptr_t)owner);
        return 0;
    }
    return (uintptr_t)owner;
}

uint32_t pc_cu_tree_count(uint64_t handle) {
    return ((OwnedTree *)(uintptr_t)handle)->tree.count;
}

int32_t pc_cu_tree_cut(uint64_t handle) {
    return ((OwnedTree *)(uintptr_t)handle)->tree.truncated;
}

void pc_cu_node_free(uint64_t handle) {
    CuAttributes *a = (CuAttributes *)(uintptr_t)handle;
    if (!a) return;
    for (int j = 0; j < 4; j++) free(a->fields[j]);
    free(a);
}

uint64_t pc_cu_node(uint64_t handle, uint32_t index, int32_t live, uint64_t token, CuNode *out) {
    CuTree *tree = &((OwnedTree *)(uintptr_t)handle)->tree;
    if (index >= tree->count || pc_cu_cancelled(token)) return 0;
    CuAttributes *a = calloc(1, sizeof(*a));
    if (!a) return 0;
    a->info.parent = tree->items[index].parent;
    a->info.depth = tree->items[index].depth;
    if (!cu_describe(tree, index, a, live != 0, token)) {
        pc_cu_node_free((uintptr_t)a);
        return 0;
    }
    *out = a->info;
    return (uintptr_t)a;
}

uint64_t pc_cu_node_field(uint64_t handle, uint32_t field, uint8_t *dest, size_t cap) {
    CuAttributes *a = (CuAttributes *)(uintptr_t)handle;
    if (field >= 4 || !a->fields[field]) return 0;
    size_t n = strlen(a->fields[field]);
    if (n && n <= cap) memcpy(dest, a->fields[field], n);
    return n;
}

int32_t pc_cu_apply(uint64_t handle, uint32_t index, uint32_t action, const uint8_t *value, size_t length,
                    uint64_t token) {
    CuTree *tree = &((OwnedTree *)(uintptr_t)handle)->tree;
    if (index >= tree->count || pc_cu_cancelled(token)) return -1;
    return cu_apply(tree, index, action, value, length, token);
}

int32_t pc_cu_browser(const uint8_t *name, size_t n) {
    char *path = copy_bytes(name, n);
    if (!path) return -1;
    int32_t kind = cu_browser(path);
    free(path);
    return kind;
}

int32_t pc_cu_web_access(uint32_t pid) {
    return cu_web_access(pid);
}
