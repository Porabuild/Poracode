// An isolated Xvfb test client. No real desktop or clipboard access.
#include "../keymap.h"
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/Xcomposite.h>
#include <X11/extensions/Xfixes.h>
#include <assert.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static Window make_window(Display *d, const char *name, int x, long mask) {
    Window w = XCreateSimpleWindow(d, DefaultRootWindow(d), x, 20, 240, 160, 0, 0, 0xf1a046);
    XClassHint cls = {"cu-test", "CuTest"};
    XSetClassHint(d, w, &cls);
    XStoreName(d, w, name);
    XSelectInput(d, w, mask);
    XMapWindow(d, w);
    return w;
}

int main(void) {
    symbols();
    assert(getenv("CU_XVFB_ISOLATED") && !strcmp(getenv("CU_XVFB_ISOLATED"), "1"));
    Display *d = XOpenDisplay(NULL);
    assert(d);
    int event, error, major, minor;
    assert(XCompositeQueryExtension(d, &event, &error) && XCompositeQueryVersion(d, &major, &minor));
    Window a =
        make_window(d, "Test window", 10,
                    KeyPressMask | KeyReleaseMask | ButtonPressMask | ButtonReleaseMask | ButtonMotionMask);
    Window b = make_window(d, "No events", 280, 0);
    Window overlay = make_window(d, "Poracode Computer Use Overlay", 550, 0);
    XCompositeRedirectWindow(d, a, CompositeRedirectAutomatic);
    XClearWindow(d, a);
    XSetInputFocus(d, b, RevertToParent, CurrentTime);
    XSync(d, False);
    assert(XFixesQueryExtension(d, &event, &error));
    XFixesCursorImage *before = XFixesGetCursorImage(d);
    assert(before);
    printf("%lu %lu %lu\n", a, b, overlay);
    fflush(stdout);
    int presses = 0, keys = 0, x = 0, y = 0, wheel = 0;
    for (;;) {
        while (XPending(d)) {
            XEvent e;
            XNextEvent(d, &e);
            if (e.type == ButtonPress) {
                presses++;
                if (e.xbutton.button >= 4 && e.xbutton.button <= 7) wheel = 10 * wheel + e.xbutton.button;
                x = e.xbutton.x;
                y = e.xbutton.y;
            }
            if (e.type == MotionNotify) {
                x = e.xmotion.x;
                y = e.xmotion.y;
            }
            if (e.type == KeyPress && e.xkey.keycode) keys++;
        }
        struct pollfd fds[] = {{STDIN_FILENO, POLLIN, 0}, {ConnectionNumber(d), POLLIN, 0}};
        if (poll(fds, 2, 30000) <= 0) break;
        if (!fds[0].revents) continue;
        char c;
        if (read(STDIN_FILENO, &c, 1) != 1 || c != '?') break;
        Window focus;
        int revert;
        XGetInputFocus(d, &focus, &revert);
        XFixesCursorImage *after = XFixesGetCursorImage(d);
        assert(after);
        int steady = focus == b && before->x == after->x && before->y == after->y;
        XFree(after);
        printf("%d %d %d %d %d %d\n", presses, keys, x, y, steady, wheel);
        fflush(stdout);
    }
    XFree(before);
    XCloseDisplay(d);
    return 0;
}
