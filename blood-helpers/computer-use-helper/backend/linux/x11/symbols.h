#ifndef PORACODE_COMPUTER_USE_X11_SYMBOLS_H
#define PORACODE_COMPUTER_USE_X11_SYMBOLS_H
#include "../../input.h"

// X11 and the RemoteDesktop portal consume the same KeySym values.
// The caller supplies the XK_* vocabulary from the platform headers.
static inline uint32_t cu_named_keysym(uint32_t token) {
    static const uint32_t names[] = {
        XK_Return,    XK_Tab,       XK_Escape, XK_space, XK_BackSpace, XK_Delete, XK_Insert,
        XK_Caps_Lock, XK_Left,      XK_Up,     XK_Right, XK_Down,      XK_Home,   XK_End,
        XK_Page_Up,   XK_Page_Down, XK_period, XK_comma, XK_slash,     XK_minus,  XK_plus};
    if (token >= CU_NAMED && token < CU_NAMED + sizeof(names) / sizeof(*names))
        return names[token - CU_NAMED];
    if (token >= CU_FN && token < CU_FN + 24) return XK_F1 + (token - CU_FN);
    if (token >= CU_KP && token < CU_KP + 10) return XK_KP_0 + (token - CU_KP);
    return 0;
}

static inline size_t cu_modifiers(uint32_t flags, uint32_t out[4]) {
    size_t i = 0;
    if (flags & CU_CONTROL) out[i++] = XK_Control_L;
    if (flags & CU_SHIFT) out[i++] = XK_Shift_L;
    if (flags & CU_ALT) out[i++] = XK_Alt_L;
    if (flags & CU_META) out[i++] = XK_Super_L;
    return i;
}

#endif
