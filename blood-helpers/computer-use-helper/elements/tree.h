#ifndef PORACODE_COMPUTER_USE_TREE_H
#define PORACODE_COMPUTER_USE_TREE_H
#include "../backend/desktop.h"

// Bits follow protocol/actions.rs declaration order. The API returns raw
// platform attributes; canonical roles, stable ids and policy live in Blood.
enum {
    CU_INVOKE = 1,
    CU_TOGGLE = 2,
    CU_SELECT = 4,
    CU_EXPAND = 8,
    CU_COLLAPSE = 16,
    CU_SET_VALUE = 32,
    CU_SCROLL = 64,
    CU_CONTEXT = 128,
    CU_CLICK = 256
};
enum {
    CU_DISABLED = 1,
    CU_FOCUSED = 2,
    CU_OFFSCREEN = 4,
    CU_EXPANDED = 8,
    CU_CAN_EXPAND = 16,
    CU_NO_ORIGIN = 32,
    CU_KNOWN_VALUE = 64,
    CU_EDITABLE_TEXT = 128
};
enum {
    CU_ELEMENT_STALE = -1,
    CU_NON_NUMERIC = -2,
    CU_ATSPI_ERROR = -3,
    CU_UIA_ACTION = -4,
    CU_UIA_WRITE = -5,
    CU_UIA_PATTERN = -6,
    CU_ELEMENT_UNSUPPORTED = -7
};
typedef struct {
    CuRect bounds;
    uint32_t flags, actions, parent, depth;
} CuNode;

typedef struct {
    char *fields[4];
    CuNode info;
} CuAttributes;

typedef struct {
    void *object;
    uint32_t parent, depth;
} CuHandle;

// A platform root and its native descendants live until the last read/action
// lease ends. After publication only the reference counter may be mutated.
typedef struct {
    CuWindow window;
    char *title;
    CuHandle *items;
    uint32_t count, limit;
    bool truncated, failed;
    void *context;
} CuTree;

#ifdef __cplusplus
extern "C" {
#endif
bool cu_add(CuTree *tree, uint32_t parent, void *owned);
void cu_field(CuAttributes *a, int field, const char *s);
bool cu_root(CuTree *tree, bool hit, CuPoint pt, uint64_t token);
bool cu_same(void *left, void *right);
void cu_release_object(void *);
void cu_release_context(void *);
bool cu_describe(CuTree *tree, uint32_t index, CuAttributes *out, bool live, uint64_t token);
int32_t cu_apply(const CuTree *tree, uint32_t index, uint32_t action, const uint8_t *value, size_t size,
                 uint64_t token);
int32_t cu_web_access(uint32_t pid);
int32_t cu_browser(const char *app);
#ifdef __cplusplus
}
#endif
#endif
