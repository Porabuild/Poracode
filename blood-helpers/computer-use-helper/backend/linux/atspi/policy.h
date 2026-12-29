#ifndef PORACODE_ATSPI_POLICY_H
#define PORACODE_ATSPI_POLICY_H
#include "../../input.h"
#include <stdlib.h>
#include <string.h>
#include <strings.h>

// The low word returned by org.a11y.atspi.Accessible.GetState.
#define STATE_ACTIVE (1u << 1)
#define STATE_ENABLED (1u << 8)
#define STATE_FOCUSED (1u << 12)
#define STATE_ICONIFIED (1u << 15)
#define STATE_SENSITIVE (1u << 24)
#define STATE_SHOWING (1u << 25)

static inline bool cu_cacheable_reference(bool unique_bus, bool object_path, const char *path) {
    return unique_bus && object_path && strcmp(path, "/org/a11y/atspi/null") && strlen(path) <= 4096;
}

static inline bool cu_window_active(uint32_t state) { return (state & (STATE_ACTIVE | STATE_FOCUSED)) != 0; }

static inline bool cu_numeric_value(const char *text, double (*parse)(const char *, char **), double *out) {
    // Rust accepts signed decimal and IEEE spellings but rejects leading
    // whitespace, hexadecimal extensions and a NaN payload.
    if (!*text) return false;
    const char *body = text + (*text == '+' || *text == '-');
    if (text[strspn(text, "+-0123456789.eE")] && strcasecmp(body, "inf") && strcasecmp(body, "infinity") &&
        strcasecmp(body, "nan"))
        return false;
    char *end;
    double value = parse(text, &end);
    if (*end) return false;
    *out = value;
    return true;
}

static inline uint32_t cu_focus_notes(bool grabbed) {
    return CU_SEMANTIC | (grabbed ? CU_FOCUS_CHANGED : CU_VERIFIED);
}

static inline bool cu_accessible_candidate(const CuWindow *target, const CuWindow *w) {
    if (target->pid && target->pid != w->pid) return false;
    if (target->flags & CU_ATSPI) return w->id == target->id;
    // For X11, require a unique match in this process, allowing for decorations.
    if (!target->pid) return false;
    CuRect a = target->frame, b = w->frame;
    return llabs((int64_t)a.x - b.x) <= 32 && llabs((int64_t)a.y - b.y) <= 32 &&
           llabs((int64_t)a.width - b.width) <= 64 && llabs((int64_t)a.height - b.height) <= 64;
}
#endif
