#ifndef PORACODE_COMPUTER_USE_LINUX_H
#define PORACODE_COMPUTER_USE_LINUX_H
#include "../desktop.h"
#include "../input.h"
#include "../../capture/frame.h"
#include "../../elements/tree.h"
#include <gio/gio.h>
#include <X11/Xlib.h>
#include <X11/keysym.h>
#include "x11/symbols.h"

typedef struct {
    Window id, frame;
    CuRect client, outer;
    uint32_t pid;
    bool minimized;
} XTarget;

Display *cu_xopen(void);
bool cu_xsync(Display *);
bool cu_xwindow(Display *, Window, XTarget *);
bool cu_xowner(Display *, const CuWindow *, XTarget *);
bool cu_xactive(Display *, XTarget *);
int cu_xactivate(Display *, XTarget *, uint64_t);
int cu_xkey(Display *, XTarget *, const CuGesture *, const uint8_t *, size_t, const uint32_t *, size_t,
            uint64_t, CuReport *);
uint32_t cu_keysym(uint32_t token);
void cu_catalog(CuList *, uint64_t);
void cu_accessible_windows(CuList *, uint64_t);
int cu_atspi_focus(const CuWindow *, uint64_t, CuReport *, CuRect *live_frame);
int cu_portal_input(const CuGesture *, const uint8_t *, size_t, const uint32_t *, size_t, const CuPoint *,
                    size_t, uint64_t, CuReport *);
int cu_portal_capture(CuFrame *, const CuWindow *, uint64_t);
bool cu_desktop_bounds(CuRect *);
char *cu_process_path(uint32_t pid, const char *fallback);

static inline void cu_bus_error(uint64_t token, const char *source, const char *phase, const char *message) {
    const char prefix[] = "GDBus.Error:";
    if (g_str_has_prefix(message, prefix)) message += sizeof(prefix) - 1;
    char detail[4096];
    g_snprintf(detail, sizeof(detail), "%s %s: %s", source, phase, message);
    (void)cu_diagnostic(token, 0, detail);
}
#endif
