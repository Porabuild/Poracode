#ifndef PORACODE_COMPUTER_USE_INPUT_H
#define PORACODE_COMPUTER_USE_INPUT_H
#include "desktop.h"

enum { CU_ACTIVATE, CU_PRESS, CU_WHEEL, CU_DRAG, CU_TEXT, CU_KEY };
enum { CU_SHIFT = 1, CU_CONTROL = 2, CU_ALT = 4, CU_META = 8 };
enum {
    CU_FOCUS_CHANGED = 1,
    CU_CHROMIUM = 2,
    CU_FOCUS_UNKNOWN = 4,
    CU_CONTEXT_NOTE = 8,
    CU_MODIFIERS_ONLY = 16,
    CU_SEMANTIC = 32,
    CU_VERIFIED = 64
};
enum {
    CU_SENT = 0,
    CU_GONE = -1,
    CU_LOCKED = -2,
    CU_PERMISSION = -3,
    CU_BACKGROUND = -4,
    CU_FOCUS = -5,
    CU_UNMAPPED = -6,
    CU_MODIFIERS = -7,
    CU_SECURE = -8,
    CU_ELEVATED = -9,
    CU_UNRESPONSIVE = -10,
    CU_DECORATION = -11,
    CU_CORE_EVENTS = -12,
    CU_MINIMIZED_WINDOW = -13,
    CU_WAYLAND = -14,
    CU_ACTIVATION_FAILED = -15,
    CU_SEND_FAILED = -16,
    CU_BAD_COORDINATE = -17,
    CU_NO_DEVICES = -18,
    CU_NO_MONITOR = -19,
    CU_OUTSIDE_MONITOR = -20,
    CU_ATSPI_FOCUS_DECLINED = -21,
    CU_ATSPI_FOCUS_TIMEOUT = -22
};

typedef struct {
    CuWindow window;
    CuPoint start;
    // Wayland accepts continuous axes. Other APIs quantize at the call site.
    double x, y, dx, dy;
    uint32_t kind, foreground, button, count, modifiers;
} CuGesture;

typedef struct {
    int64_t target;
    uint32_t notes, detail;
} CuReport;

// Keys are Unicode scalars, or CU_NAMED plus the public key's ordinal.
#define CU_NAMED 0x110000u
#define CU_FN (CU_NAMED + 32)
#define CU_KP (CU_NAMED + 64)
#ifdef __cplusplus
extern "C" {
#endif
int32_t pc_cu_send(const CuGesture *, const uint8_t *title, size_t title_len, const uint8_t *text,
                   size_t text_len, const uint32_t *keys, size_t key_count, const CuPoint *path, size_t steps,
                   uint64_t token, CuReport *out);
#ifdef __cplusplus
}
#endif
#endif
