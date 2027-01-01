#pragma once

// A separate XCB connection keeps passive grabs and replies off the
// toolkit's event queue. Never claim a Wayland-wide shortcut via XWayland.
static int has_display(const char *variable) {
    const char *value=getenv(variable);
    return value && *value;
}
#if __has_include(<xcb/xcb.h>)
#include <xcb/xcb.h>
#define X_API(X) X(connect) X(disconnect) X(get_setup) X(setup_roots_iterator) X(screen_next) \
    X(get_keyboard_mapping) X(get_keyboard_mapping_reply) X(get_keyboard_mapping_keysyms) \
    X(grab_key_checked) X(request_check) X(ungrab_key) X(flush) X(poll_for_event) X(get_file_descriptor) X(connection_has_error)
#define X_FIELD(name) static __typeof__(&xcb_##name) x_##name;
X_API(X_FIELD)
static xcb_connection_t *keys;
static xcb_window_t root_window;
static struct binding { uint32_t id; uint16_t mods; uint8_t key; } bindings[32];

static int x_fd(void) {
    return keys && !x_connection_has_error(keys) ? x_get_file_descriptor(keys) : -1;
}
static int x_open(void) {
    if (keys) return 1;
    if (!has_display("DISPLAY") || has_display("WAYLAND_DISPLAY")) return 0;
    static void *lib;
    if (!lib) lib=dlopen("libxcb.so.1",RTLD_LOCAL|RTLD_NOW);
    if (!lib) return 0;
#define X_LOAD(name) if (!(x_##name=dlsym(lib,"xcb_" #name))) return 0;
    X_API(X_LOAD)
    int screen=0;
    xcb_connection_t *connection=x_connect(NULL,&screen);
    if (!connection) return 0;
    const xcb_setup_t *setup=x_get_setup(connection);
    if (setup) {
        xcb_screen_iterator_t it=x_setup_roots_iterator(setup);
        while (it.rem && screen-->0) x_screen_next(&it);
        if (it.rem) {keys=connection;root_window=it.data->root;return 1;}
    }
    x_disconnect(connection);
    return 0;
}
static uint8_t x_key(uint32_t symbol) {
    const xcb_setup_t *setup=x_get_setup(keys);
    if (!setup) return 0;
    uint8_t n=setup->max_keycode-setup->min_keycode+1;
    xcb_get_keyboard_mapping_reply_t *map=x_get_keyboard_mapping_reply(keys,
        x_get_keyboard_mapping(keys,setup->min_keycode,n),NULL);
    if (!map) return 0;
    xcb_keysym_t *symbols=x_get_keyboard_mapping_keysyms(map);
    uint8_t code=0;
    // Prefer the primary layout, then try the unshifted symbol of each
    // alternate pair. The server's reply length is in 32-bit keysyms.
    size_t stride=map->keysyms_per_keycode;
    for (size_t column=0;column<stride && !code;column+=2) {
        for (unsigned i=0;i<n;i++) {
            size_t index=(size_t)i*stride+column;
            if (index>=(size_t)map->length) break;
            if (symbols[index]==symbol) {code=setup->min_keycode+i;break;}
        }
    }
    free(map);
    return code;
}
static uint32_t x_hotkey(uint32_t id,uint32_t code,uint32_t mods,uint32_t add) {
    if (!standalone || !id || !x_open()) return 0;
    const unsigned locks[]={0,XCB_MOD_MASK_LOCK,XCB_MOD_MASK_2,XCB_MOD_MASK_LOCK|XCB_MOD_MASK_2};
    for (unsigned i=0;i<32;i++) {
        struct binding *b=&bindings[i];
        if (!add && b->id==id) {
            for (int j=0;j<4;j++) x_ungrab_key(keys,b->key,root_window,b->mods|locks[j]);
            b->id=0;x_flush(keys);return 1;
        }
        if (!add || b->id) continue;
        uint8_t key=x_key(code);
        if (!key) return 0;
        uint16_t mask=(mods&1 ? XCB_MOD_MASK_CONTROL : 0)|(mods&2 ? XCB_MOD_MASK_SHIFT : 0)|
            (mods&4 ? XCB_MOD_MASK_1 : 0)|(mods&8 ? XCB_MOD_MASK_4 : 0);
        for (int j=0;j<4;j++) {
            xcb_generic_error_t *err=x_request_check(keys,x_grab_key_checked(keys,0,root_window,
                mask|locks[j],key,XCB_GRAB_MODE_ASYNC,XCB_GRAB_MODE_ASYNC));
            if (err) {
                free(err);
                while (j-->0) x_ungrab_key(keys,key,root_window,mask|locks[j]);
                x_flush(keys);return 0;
            }
        }
        *b=(struct binding){id,mask,key};
        return 1;
    }
    return 0;
}
static int x_poll(void) {
    if (!keys) return 0;
    for (int i=0;i<64;i++) {
        xcb_generic_event_t *event=x_poll_for_event(keys);
        if (!event) return 0;
        if (event->response_type==XCB_KEY_PRESS) {
            xcb_key_press_event_t *p=(xcb_key_press_event_t *)event;
            unsigned state=p->state & (XCB_MOD_MASK_CONTROL|XCB_MOD_MASK_SHIFT|XCB_MOD_MASK_1|XCB_MOD_MASK_4);
            for (int j=0;j<32;j++) {
                struct binding b=bindings[j];
                if (b.id && b.key==p->detail && b.mods==state) hotkey_fired(b.id);
            }
        }
        free(event);
    }
    return 1;
}
static void x_stop(void) {
    if (keys) x_disconnect(keys);
    keys=NULL;memset(bindings,0,sizeof bindings);
}
#else
static uint32_t x_hotkey(uint32_t id,uint32_t code,uint32_t mods,uint32_t add) {
    (void)id;(void)code;(void)mods;(void)add;return 0;
}
static int x_poll(void) {return 0;}
static int x_fd(void) {return -1;}
static void x_stop(void) {}
#endif
