#ifndef CU_TEST_KEYMAP_H
#define CU_TEST_KEYMAP_H
#include "darwin/expect.h"

#ifdef __linux__
#include <X11/keysym.h>
#else
// The macOS test uses symbolic stand-ins. The Xvfb client repeats the same
// assertions with the real X11 definitions from the runner's headers.
enum {
    XK_Alt_L = 1,
    XK_BackSpace,
    XK_Caps_Lock,
    XK_Control_L,
    XK_Delete,
    XK_Down,
    XK_End,
    XK_Escape,
    XK_Home,
    XK_Insert,
    XK_Left,
    XK_Page_Down,
    XK_Page_Up,
    XK_Return,
    XK_Right,
    XK_Shift_L,
    XK_Super_L,
    XK_Tab,
    XK_Up,
    XK_comma,
    XK_minus,
    XK_period,
    XK_plus,
    XK_slash,
    XK_space,
    XK_F1 = 64,
    XK_KP_0 = 96
};
#endif
#include "../backend/linux/x11/symbols.h"

static void symbols(void) {
    const uint32_t expected[] = {XK_Return, XK_Tab,       XK_Escape,  XK_space,     XK_BackSpace, XK_Delete,
                                 XK_Insert, XK_Caps_Lock, XK_Left,    XK_Up,        XK_Right,     XK_Down,
                                 XK_Home,   XK_End,       XK_Page_Up, XK_Page_Down, XK_period,    XK_comma,
                                 XK_slash,  XK_minus,     XK_plus};
    for (unsigned j = 0; j < sizeof(expected) / sizeof(*expected); ++j)
        EXPECT(cu_named_keysym(CU_NAMED + j) == expected[j]);
    EXPECT(!cu_named_keysym(0xe9) && !cu_named_keysym(CU_NAMED + 21));
    EXPECT(cu_named_keysym(CU_FN + 23) == XK_F1 + 23 && !cu_named_keysym(CU_FN + 24));
    EXPECT(cu_named_keysym(CU_KP + 9) == XK_KP_0 + 9 && !cu_named_keysym(CU_KP + 10));
    uint32_t out[4];
    EXPECT(cu_modifiers(CU_SHIFT | CU_META | CU_CONTROL | CU_ALT, out) == 4);
    EXPECT(out[0] == XK_Control_L && out[1] == XK_Shift_L && out[2] == XK_Alt_L && out[3] == XK_Super_L);
    EXPECT(cu_modifiers(CU_ALT | CU_SHIFT, out) == 2 && out[0] == XK_Shift_L && out[1] == XK_Alt_L);
    EXPECT(!cu_modifiers(0, out));
}
#endif
