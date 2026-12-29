#ifndef PORACODE_COMPUTER_USE_AX_H
#define PORACODE_COMPUTER_USE_AX_H
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include "../../elements/tree.h"

bool cu_screen_locked(void);
bool cu_owner(const CuWindow *w);
id cu_attr(AXUIElementRef node, NSString *attribute);
AXUIElementRef cu_find_window(AXUIElementRef app, const CuWindow *window, NSString *title);
bool cu_window_matches(AXUIElementRef node, const CuWindow *window, NSString *title);
bool cu_belongs(AXUIElementRef node, const CuWindow *window, NSString *title);
bool cu_focused_window(const CuWindow *window, NSString *title);
bool cu_frontmost(const CuWindow *window);
bool cu_focus(const CuWindow *window, NSString *title, bool raise, bool *changed);
#endif
