// Darwin notification adapter. Included only on macOS, after notification.h.
// Uses the public UserNotifications API through the Objective-C runtime so the
// translation unit stays plain C. Notification text is display-only, is
// decoded from length-delimited UTF-8 bytes, and is never logged or sent
// anywhere except as the title/body of a local notification request.
//
// Operational requirements:
// - Run from a real .app bundle with a non-empty CFBundleIdentifier. An
//   unbundled process is reported unsupported before the notification center
//   is touched, because UserNotifications requires a bundle proxy.
// - macOS asks for permission once, when the first notification is due. That
//   notification waits for the answer. A refusal dismisses its ticket, and a
//   settled refusal is never asked again.
// - Install and call from the single UI thread. OS callbacks may arrive on
//   other threads and only touch the locked ticket table plus the parent's
//   thread-safe pc_notice_complete callback.

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <pthread.h>

#ifndef PC_NOTICE_TEST
#include <CoreFoundation/CoreFoundation.h>
#include <objc/message.h>
#include <objc/runtime.h>
#endif

enum {
    PCN_TICKET_CAP = 64,
    PCN_MAX_TEXT_BYTES = 65536,
    PCN_ID_BYTES = 32,
    PCN_AUTH_UNDECIDED = 0,
    PCN_AUTH_DENIED = 1,
    PCN_AUTH_AUTHORIZED = 2,
    PCN_ASK_SOUND = (1 << 1),
    PCN_ASK_ALERT = (1 << 2),
    PCN_SETTINGS_REFRESH_MS = 1000,
    PCN_PRESENT_SOUND = (1 << 1),
    PCN_PRESENT_LIST = (1 << 3),
    PCN_PRESENT_BANNER = (1 << 4)
};

#define PCN_ID_PREFIX "pc-notice-"
#define PCN_CATEGORY_ID "com.poracode.blood.notice"

typedef struct {
    uint64_t ident;
    uint64_t serial;
    uint64_t host;
    int used;
} PcnTicket;

// Text of one accepted notification while macOS asks for permission.
typedef struct {
    uint64_t serial;
    uint64_t title_len;
    uint64_t body_len;
    uint32_t sound;
    uint8_t text[];
} PcnHeld;

static pthread_mutex_t pcn_mutex = PTHREAD_MUTEX_INITIALIZER;
static int pcn_service = 0;
static int pcn_active = 0;
static uint64_t pcn_host = 0;
static uint64_t pcn_generation = 0;
static uint64_t pcn_next_serial = 1;
static PcnTicket pcn_tickets[PCN_TICKET_CAP];
static int pcn_auth_known = 0;
static long pcn_auth_status = 0;
static int pcn_settings_inflight = 0;
static int pcn_settings_attempted = 0;
static uint64_t pcn_settings_last_ms = 0;
static int pcn_categories_ready = 0;
static int pcn_categories_inflight = 0;

// Platform backend. The default definitions live at the bottom of this file;
// PC_NOTICE_TEST supplies lightweight mocks instead (no OS notifications).
static int pcn_os_setup(void);
static int pcn_os_request_settings(uint64_t generation);
static int pcn_os_begin_categories(uint64_t generation);
// Takes ownership of held only when it returns 1.
static int pcn_os_ask(PcnHeld *held);
static int pcn_os_submit(uint64_t serial, const uint8_t *title, uint64_t title_len,
                         const uint8_t *body, uint64_t body_len, uint32_t sound);
static void pcn_os_remove_many(const char *const *ids, size_t count);
static void pcn_os_shutdown(void);

static uint64_t pcn_now_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

static void pcn_make_id(uint64_t serial, char out[PCN_ID_BYTES]) {
    snprintf(out, PCN_ID_BYTES, PCN_ID_PREFIX "%llu", (unsigned long long)serial);
}

// Length-delimited UTF-8 to UTF-16. Invalid, truncated, overlong, surrogate
// and out-of-range input is replaced with U+FFFD; embedded NUL is preserved.
// Output capacity must be at least length uint16_t units.
static size_t pcn_decode_utf8(const uint8_t *bytes, uint64_t length, uint16_t *out) {
    size_t total = (size_t)length;
    size_t at = 0;
    size_t written = 0;
    if (total == 0) return 0;
    while (at < total) {
        uint8_t lead = bytes[at];
        if (lead < 0x80u) {
            out[written++] = (uint16_t)lead;
            at += 1;
            continue;
        }
        size_t need = 0;
        uint32_t point = 0;
        if (lead >= 0xC2u && lead <= 0xDFu) {
            need = 2;
            point = (uint32_t)(lead & 0x1Fu);
        } else if (lead >= 0xE0u && lead <= 0xEFu) {
            need = 3;
            point = (uint32_t)(lead & 0x0Fu);
        } else if (lead >= 0xF0u && lead <= 0xF4u) {
            need = 4;
            point = (uint32_t)(lead & 0x07u);
        } else {
            out[written++] = 0xFFFDu;
            at += 1;
            continue;
        }
        if (at + need > total) {
            out[written++] = 0xFFFDu;
            at += 1;
            continue;
        }
        int valid = 1;
        for (size_t k = 1; k < need; ++k) {
            uint8_t byte = bytes[at + k];
            if ((byte & 0xC0u) != 0x80u) {
                valid = 0;
                break;
            }
            point = (point << 6) | (uint32_t)(byte & 0x3Fu);
        }
        if (valid) {
            if (need == 3 && (point < 0x800u || (point >= 0xD800u && point <= 0xDFFFu))) valid = 0;
            if (need == 4 && (point < 0x10000u || point > 0x10FFFFu)) valid = 0;
        }
        if (!valid) {
            out[written++] = 0xFFFDu;
            at += 1;
            continue;
        }
        if (point <= 0xFFFFu) {
            out[written++] = (uint16_t)point;
        } else {
            point -= 0x10000u;
            out[written++] = (uint16_t)(0xD800u + (point >> 10));
            out[written++] = (uint16_t)(0xDC00u + (point & 0x3FFu));
        }
        at += need;
    }
    return written;
}

static int pcn_find_serial_locked(uint64_t serial) {
    for (int i = 0; i < PCN_TICKET_CAP; ++i) {
        if (pcn_tickets[i].used && pcn_tickets[i].serial == serial) return i;
    }
    return -1;
}

static int pcn_find_ident_locked(uint64_t ident) {
    for (int i = 0; i < PCN_TICKET_CAP; ++i) {
        if (pcn_tickets[i].used && pcn_tickets[i].ident == ident) return i;
    }
    return -1;
}

static void pcn_emit_complete(uint64_t host, uint64_t ident, uint32_t clicked) {
    if (host && ident) pc_notice_complete(host, ident, clicked);
}

static void pcn_settings_returned(uint64_t generation, int known, long status) {
    pthread_mutex_lock(&pcn_mutex);
    if (pcn_active && pcn_generation == generation) {
        pcn_settings_inflight = 0;
        if (known) {
            pcn_auth_known = 1;
            pcn_auth_status = status;
        }
    }
    pthread_mutex_unlock(&pcn_mutex);
}

static void pcn_categories_returned(uint64_t generation, int ok) {
    pthread_mutex_lock(&pcn_mutex);
    if (pcn_active && pcn_generation == generation) {
        pcn_categories_inflight = 0;
        pcn_categories_ready = ok ? 1 : 0;
    }
    pthread_mutex_unlock(&pcn_mutex);
}

// Add-request completion. A failure completes the active ticket once as an OS
// dismissal. A completion for a ticket already removed by close/shutdown is
// stale: cancel any late delivery and never notify the parent.
static void pcn_add_completed(uint64_t serial, int failed) {
    if (!serial) return;
    char idbuf[PCN_ID_BYTES];
    uint64_t host = 0;
    uint64_t ident = 0;
    pcn_make_id(serial, idbuf);
    pthread_mutex_lock(&pcn_mutex);
    int index = pcn_find_serial_locked(serial);
    if (index >= 0 && failed) {
        host = pcn_tickets[index].host;
        ident = pcn_tickets[index].ident;
        memset(&pcn_tickets[index], 0, sizeof pcn_tickets[index]);
    }
    pthread_mutex_unlock(&pcn_mutex);
    if (index < 0) {
        const char *ids[1];
        ids[0] = idbuf;
        pcn_os_remove_many(ids, 1);
        return;
    }
    if (failed) pcn_emit_complete(host, ident, 0);
}

static void pcn_response_received(uint64_t serial, int clicked) {
    if (!serial) return;
    uint64_t host = 0;
    uint64_t ident = 0;
    pthread_mutex_lock(&pcn_mutex);
    int index = pcn_find_serial_locked(serial);
    if (index >= 0) {
        host = pcn_tickets[index].host;
        ident = pcn_tickets[index].ident;
        memset(&pcn_tickets[index], 0, sizeof pcn_tickets[index]);
    }
    pthread_mutex_unlock(&pcn_mutex);
    if (host && ident) pcn_emit_complete(host, ident, clicked ? 1u : 0u);
}

// The answer can arrive on any thread, after close or shutdown. Only a ticket
// that is still live may be delivered.
static void pcn_permission_returned(PcnHeld *held, int granted) {
    if (!held) return;
    pthread_mutex_lock(&pcn_mutex);
    int live = pcn_active && pcn_find_serial_locked(held->serial) >= 0;
    if (live) {
        pcn_auth_known = 1;
        pcn_auth_status = granted ? PCN_AUTH_AUTHORIZED : PCN_AUTH_DENIED;
    }
    pthread_mutex_unlock(&pcn_mutex);
    if (live && (!granted || !pcn_os_submit(held->serial, held->text, held->title_len,
                                            held->text + held->title_len, held->body_len,
                                            held->sound))) {
        pcn_add_completed(held->serial, 1);
    }
    free(held);
}

static PcnHeld *pcn_hold(uint64_t serial, const uint8_t *title, uint64_t title_len,
                         const uint8_t *body, uint64_t body_len, uint32_t sound) {
    PcnHeld *held = malloc(sizeof *held + (size_t)title_len + (size_t)body_len);
    if (!held) return NULL;
    held->serial = serial;
    held->title_len = title_len;
    held->body_len = body_len;
    held->sound = sound;
    if (title_len) memcpy(held->text, title, (size_t)title_len);
    if (body_len) memcpy(held->text + title_len, body, (size_t)body_len);
    return held;
}

static int pcn_request_settings_now(uint64_t generation) {
    int ok = pcn_os_request_settings(generation);
    if (!ok) {
        pthread_mutex_lock(&pcn_mutex);
        if (pcn_active && pcn_generation == generation) pcn_settings_inflight = 0;
        pthread_mutex_unlock(&pcn_mutex);
    }
    return ok;
}

static int pcn_request_categories_now(uint64_t generation) {
    int ok = pcn_os_begin_categories(generation);
    if (!ok) {
        pthread_mutex_lock(&pcn_mutex);
        if (pcn_active && pcn_generation == generation) pcn_categories_inflight = 0;
        pthread_mutex_unlock(&pcn_mutex);
    }
    return ok;
}

uint32_t pc_notice_setup(uint64_t host) {
    if (!host) return 0;
    uint64_t refresh_generation = 0;
    uint64_t category_generation = 0;
    int refresh = 0;
    int categories = 0;

    pthread_mutex_lock(&pcn_mutex);
    if (pcn_active) {
        if (pcn_host != host) {
            pthread_mutex_unlock(&pcn_mutex);
            return 0;
        }
        if (!pcn_settings_inflight) {
            pcn_settings_inflight = 1;
            pcn_settings_attempted = 1;
            pcn_settings_last_ms = pcn_now_ms();
            refresh_generation = pcn_generation;
            refresh = 1;
        }
        if (!pcn_categories_ready && !pcn_categories_inflight) {
            pcn_categories_inflight = 1;
            category_generation = pcn_generation;
            categories = 1;
        }
        pthread_mutex_unlock(&pcn_mutex);
        if (refresh) (void)pcn_request_settings_now(refresh_generation);
        if (categories) (void)pcn_request_categories_now(category_generation);
        return 1;
    }
    pthread_mutex_unlock(&pcn_mutex);

    if (!pcn_os_setup()) {
#ifdef PC_NOTICE_PANEL
        panel_active=pc_panel_open(host);
        return panel_active;
#else
        return 0;
#endif
    }

    uint64_t generation;
    pthread_mutex_lock(&pcn_mutex);
    pcn_service = 1;
    pcn_generation += 1;
    if (!pcn_generation) pcn_generation = 1;
    generation = pcn_generation;
    pcn_active = 1;
    pcn_host = host;
    pcn_auth_known = 0;
    pcn_auth_status = 0;
    pcn_settings_attempted = 0;
    pcn_settings_last_ms = pcn_now_ms();
    pcn_settings_inflight = 1;
    pcn_categories_ready = 0;
    pcn_categories_inflight = 1;
    memset(pcn_tickets, 0, sizeof pcn_tickets);
    pthread_mutex_unlock(&pcn_mutex);

    int settings_ok = pcn_request_settings_now(generation);
    int categories_ok = pcn_request_categories_now(generation);
    if (!settings_ok || !categories_ok) {
        pc_notice_shutdown();
        return 0;
    }
    return 1;
}

uint32_t pc_notice_show(uint64_t ident, const uint8_t *title, uint64_t title_len,
                        const uint8_t *body, uint64_t body_len, uint32_t sound) {
    if (!ident) return 0;
    if (title_len > PCN_MAX_TEXT_BYTES || body_len > PCN_MAX_TEXT_BYTES) return 0;
    if ((title_len != 0 && title == NULL) || (body_len != 0 && body == NULL)) return 0;

#ifdef PC_NOTICE_PANEL
    if (panel_active) return pc_panel_show(ident,title,title_len,body,body_len);
#endif
    uint64_t serial = 0;
    uint64_t refresh_generation = 0;
    int refresh = 0;
    int fail = 0;
    int ask = 0;

    pthread_mutex_lock(&pcn_mutex);
    if (!pcn_active || !pcn_host) {
        fail = 1;
    } else if (!pcn_auth_known || (pcn_auth_status != PCN_AUTH_AUTHORIZED &&
                                   pcn_auth_status != PCN_AUTH_UNDECIDED)) {
        fail = 1;
        if (!pcn_settings_inflight) {
            uint64_t now = pcn_now_ms();
            if (!pcn_settings_attempted ||
                (now != 0 && pcn_settings_last_ms != 0 && now >= pcn_settings_last_ms &&
                 now - pcn_settings_last_ms >= PCN_SETTINGS_REFRESH_MS)) {
                pcn_settings_inflight = 1;
                pcn_settings_attempted = 1;
                pcn_settings_last_ms = now;
                refresh_generation = pcn_generation;
                refresh = 1;
            }
        }
    } else if (!pcn_categories_ready) {
        fail = 1;
    } else if (pcn_find_ident_locked(ident) >= 0) {
        fail = 1;
    } else {
        int slot = -1;
        for (int i = 0; i < PCN_TICKET_CAP; ++i) {
            if (!pcn_tickets[i].used) {
                slot = i;
                break;
            }
        }
        if (slot < 0) {
            fail = 1;
        } else {
            serial = pcn_next_serial++;
            if (!serial) serial = pcn_next_serial++;
            if (!serial) serial = 1;
            if (pcn_find_serial_locked(serial) >= 0) {
                fail = 1;
                serial = 0;
            } else {
                pcn_tickets[slot].used = 1;
                pcn_tickets[slot].ident = ident;
                pcn_tickets[slot].serial = serial;
                pcn_tickets[slot].host = pcn_host;
                ask = pcn_auth_status == PCN_AUTH_UNDECIDED;
            }
        }
    }
    pthread_mutex_unlock(&pcn_mutex);

    if (refresh) {
        (void)pcn_request_settings_now(refresh_generation);
        return 0;
    }
    if (fail || !serial) return 0;
    int accepted;
    if (ask) {
        PcnHeld *held = pcn_hold(serial, title, title_len, body, body_len, sound ? 1u : 0u);
        accepted = held && pcn_os_ask(held);
        if (!accepted) free(held);
    } else {
        accepted = pcn_os_submit(serial, title, title_len, body, body_len, sound ? 1u : 0u);
    }
    if (!accepted) {
        pthread_mutex_lock(&pcn_mutex);
        int index = pcn_find_serial_locked(serial);
        if (index >= 0) memset(&pcn_tickets[index], 0, sizeof pcn_tickets[index]);
        pthread_mutex_unlock(&pcn_mutex);
        return 0;
    }
    return 1;
}

void pc_notice_close(uint64_t ident) {
#ifdef PC_NOTICE_PANEL
    if (panel_active) {pc_panel_close(ident);return;}
#endif
    if (!ident) return;
    char idbuf[PCN_ID_BYTES];
    int found = 0;
    pthread_mutex_lock(&pcn_mutex);
    int index = pcn_find_ident_locked(ident);
    if (index >= 0) {
        pcn_make_id(pcn_tickets[index].serial, idbuf);
        memset(&pcn_tickets[index], 0, sizeof pcn_tickets[index]);
        found = 1;
    }
    pthread_mutex_unlock(&pcn_mutex);
    if (found) {
        const char *ids[1];
        ids[0] = idbuf;
        pcn_os_remove_many(ids, 1);
    }
}

void pc_notice_shutdown(void) {
#ifdef PC_NOTICE_PANEL
    if (panel_active) {panel_active=0;pc_panel_shutdown();return;}
#endif
    char ids[PCN_TICKET_CAP][PCN_ID_BYTES];
    const char *ptrs[PCN_TICKET_CAP];
    size_t count = 0;
    int service = 0;
    pthread_mutex_lock(&pcn_mutex);
    for (int i = 0; i < PCN_TICKET_CAP; ++i) {
        if (pcn_tickets[i].used) {
            pcn_make_id(pcn_tickets[i].serial, ids[count]);
            ptrs[count] = ids[count];
            count++;
            memset(&pcn_tickets[i], 0, sizeof pcn_tickets[i]);
        }
    }
    if (pcn_active) {
        pcn_active = 0;
        pcn_host = 0;
        pcn_generation += 1;
        if (!pcn_generation) pcn_generation = 1;
        pcn_auth_known = 0;
        pcn_auth_status = 0;
        pcn_settings_inflight = 0;
        pcn_settings_attempted = 0;
        pcn_settings_last_ms = 0;
        pcn_categories_ready = 0;
        pcn_categories_inflight = 0;
    }
    service = pcn_service;
    pcn_service = 0;
    pthread_mutex_unlock(&pcn_mutex);
    if (count) pcn_os_remove_many(ptrs, count);
    if (service) pcn_os_shutdown();
}

#ifndef PC_NOTICE_TEST
// Objective-C runtime messaging helpers. No Objective-C compilation is used.
extern id const UNNotificationDefaultActionIdentifier;

static id pcn_center = (id)0;
static id pcn_delegate = (id)0;
static Class pcn_delegate_class = (Class)0;
static id pcn_category = (id)0;

static id pcn_msg0(id receiver, const char *name) {
    if (!receiver) return (id)0;
    return ((id (*)(id, SEL))objc_msgSend)(receiver, sel_registerName(name));
}

static void pcn_send0(id receiver, const char *name) {
    if (!receiver) return;
    ((void (*)(id, SEL))objc_msgSend)(receiver, sel_registerName(name));
}

static void pcn_send1(id receiver, const char *name, id arg) {
    if (!receiver) return;
    ((void (*)(id, SEL, id))objc_msgSend)(receiver, sel_registerName(name), arg);
}

static int pcn_responds(id receiver, const char *name) {
    if (!receiver) return 0;
    BOOL yes = ((BOOL (*)(id, SEL, SEL))objc_msgSend)(
        receiver, sel_registerName("respondsToSelector:"), sel_registerName(name));
    return yes ? 1 : 0;
}

static const char *pcn_utf8(id string) {
    if (!string) return NULL;
    return ((const char *(*)(id, SEL))objc_msgSend)(string, sel_registerName("UTF8String"));
}

static id pcn_autorelease_pool(void) {
    return pcn_msg0((id)objc_getClass("NSAutoreleasePool"), "new");
}

static id pcn_string_from_utf8(const uint8_t *bytes, uint64_t length) {
    if (length > PCN_MAX_TEXT_BYTES) return (id)0;
    if (length != 0 && !bytes) return (id)0;
    if (length == 0) {
        UniChar empty = 0;
        return (id)CFStringCreateWithCharacters(kCFAllocatorDefault, &empty, 0);
    }
    uint16_t *units = (uint16_t *)malloc((size_t)length * sizeof(uint16_t));
    if (!units) return (id)0;
    size_t count = pcn_decode_utf8(bytes, length, units);
    CFStringRef string = CFStringCreateWithCharacters(
        kCFAllocatorDefault, (const UniChar *)units, (CFIndex)count);
    free(units);
    return (id)string;
}

static uint64_t pcn_parse_id(const char *text) {
    const char prefix[] = PCN_ID_PREFIX;
    const size_t prefix_len = sizeof prefix - 1;
    if (!text || strncmp(text, prefix, prefix_len) != 0) return 0;
    const char *scan = text + prefix_len;
    if (!*scan) return 0;
    uint64_t value = 0;
    while (*scan) {
        if (*scan < '0' || *scan > '9') return 0;
        unsigned digit = (unsigned)(*scan - '0');
        if (value > (UINT64_MAX - digit) / 10u) return 0;
        value = value * 10u + digit;
        ++scan;
    }
    return value;
}

static int pcn_generation_live(uint64_t generation) {
    pthread_mutex_lock(&pcn_mutex);
    int live = pcn_active && pcn_generation == generation;
    pthread_mutex_unlock(&pcn_mutex);
    return live;
}

static void pcn_will_present(id self, SEL command, id center, id notification,
                             void (^completion)(unsigned long)) {
    (void)self;
    (void)command;
    (void)center;
    unsigned long options = (unsigned long)(PCN_PRESENT_LIST | PCN_PRESENT_BANNER);
    id request = pcn_msg0(notification, "request");
    id content = pcn_msg0(request, "content");
    id sound = pcn_msg0(content, "sound");
    if (sound) options |= (unsigned long)PCN_PRESENT_SOUND;
    if (completion) completion(options);
}

static void pcn_did_receive(id self, SEL command, id center, id response,
                            void (^completion)(void)) {
    (void)self;
    (void)command;
    (void)center;
    uint64_t serial = 0;
    int clicked = 0;
    id notification = pcn_msg0(response, "notification");
    id request = pcn_msg0(notification, "request");
    id identifier = pcn_msg0(request, "identifier");
    const char *id_text = pcn_utf8(identifier);
    if (id_text) serial = pcn_parse_id(id_text);
    id action = pcn_msg0(response, "actionIdentifier");
    if (action) {
        id default_action = UNNotificationDefaultActionIdentifier;
        if (default_action) {
            if (((BOOL (*)(id, SEL, id))objc_msgSend)(
                    action, sel_registerName("isEqualToString:"), default_action)) {
                clicked = 1;
            }
        } else {
            const char *action_text = pcn_utf8(action);
            if (action_text &&
                strcmp(action_text, "com.apple.UNNotificationDefaultActionIdentifier") == 0) {
                clicked = 1;
            }
        }
    }
    if (completion) completion();
    if (serial) pcn_response_received(serial, clicked);
}

static int pcn_install_category(id existing) {
    if (!pcn_center || !pcn_category) return 0;
    if (!pcn_responds(pcn_center, "setNotificationCategories:")) return 0;
    Class set_class = objc_getClass("NSMutableSet");
    if (!set_class) return 0;
    id merged = pcn_msg0((id)set_class, "set");
    if (!merged) return 0;
    if (existing) {
        id objects = pcn_msg0(existing, "allObjects");
        if (objects) {
            unsigned long count = ((unsigned long (*)(id, SEL))objc_msgSend)(
                objects, sel_registerName("count"));
            for (unsigned long i = 0; i < count; ++i) {
                id item = ((id (*)(id, SEL, unsigned long))objc_msgSend)(
                    objects, sel_registerName("objectAtIndex:"), i);
                if (!item) continue;
                id identifier = pcn_msg0(item, "identifier");
                const char *text = pcn_utf8(identifier);
                if (text && strcmp(text, PCN_CATEGORY_ID) == 0) continue;
                pcn_send1(merged, "addObject:", item);
            }
        }
    }
    pcn_send1(merged, "addObject:", pcn_category);
    pcn_send1(pcn_center, "setNotificationCategories:", merged);
    return 1;
}

static int pcn_os_setup(void) {
    Class center_class = objc_getClass("UNUserNotificationCenter");
    if (!center_class) return 0;
    id pool = pcn_autorelease_pool();
    int ok = 0;

    id bundle = pcn_msg0((id)objc_getClass("NSBundle"), "mainBundle");
    id bundle_id = pcn_msg0(bundle, "bundleIdentifier");
    const char *bundle_text = pcn_utf8(bundle_id);
    id bundle_url = pcn_msg0(bundle, "bundleURL");
    id bundle_path = pcn_msg0(bundle_url, "path");
    const char *path_text = pcn_utf8(bundle_path);
    if (!bundle_text || !*bundle_text || !path_text) goto done;
    size_t path_len = strlen(path_text);
    if (path_len <= 4 || strcmp(path_text + path_len - 4, ".app") != 0) goto done;

    if (!class_getClassMethod(center_class, sel_registerName("currentNotificationCenter")))
        goto done;
    if (!class_getInstanceMethod(center_class, sel_registerName("delegate")) ||
        !class_getInstanceMethod(center_class, sel_registerName("setDelegate:")) ||
        !class_getInstanceMethod(center_class, sel_registerName("addNotificationRequest:withCompletionHandler:")) ||
        !class_getInstanceMethod(center_class, sel_registerName("removeDeliveredNotificationsWithIdentifiers:")) ||
        !class_getInstanceMethod(center_class, sel_registerName("removePendingNotificationRequestsWithIdentifiers:")) ||
        !class_getInstanceMethod(center_class, sel_registerName("getNotificationSettingsWithCompletionHandler:")) ||
        !class_getInstanceMethod(center_class, sel_registerName("getNotificationCategoriesWithCompletionHandler:")) ||
        !class_getInstanceMethod(center_class, sel_registerName("setNotificationCategories:"))) {
        goto done;
    }
    Class content_class = objc_getClass("UNMutableNotificationContent");
    Class request_class = objc_getClass("UNNotificationRequest");
    Class sound_class = objc_getClass("UNNotificationSound");
    Class category_class = objc_getClass("UNNotificationCategory");
    if (!content_class || !request_class || !sound_class || !category_class) goto done;
    if (!class_getClassMethod((Class)request_class, sel_registerName("requestWithIdentifier:content:trigger:")) ||
        !class_getClassMethod((Class)sound_class, sel_registerName("defaultSound")) ||
        !class_getClassMethod((Class)category_class, sel_registerName("categoryWithIdentifier:actions:intentIdentifiers:options:"))) {
        goto done;
    }
    if (!class_getInstanceMethod((Class)content_class, sel_registerName("setTitle:")) ||
        !class_getInstanceMethod((Class)content_class, sel_registerName("setBody:")) ||
        !class_getInstanceMethod((Class)content_class, sel_registerName("setCategoryIdentifier:")) ||
        !class_getInstanceMethod((Class)content_class, sel_registerName("setSound:"))) {
        goto done;
    }

    id center = ((id (*)(id, SEL))objc_msgSend)(
        (id)center_class, sel_registerName("currentNotificationCenter"));
    if (!center) goto done;
    id current_delegate = pcn_msg0(center, "delegate");
    if (current_delegate && current_delegate != pcn_delegate) goto done;

    if (!pcn_delegate) {
        if (!pcn_delegate_class) {
            Class base = (Class)objc_getClass("NSObject");
            if (!base || objc_getClass("PCNoticeDelegate") != nil) goto done;
            Class delegate_class = objc_allocateClassPair(base, "PCNoticeDelegate", 0);
            if (!delegate_class) goto done;
            if (!class_addMethod(
                    delegate_class,
                    sel_registerName("userNotificationCenter:willPresentNotification:withCompletionHandler:"),
                    (IMP)pcn_will_present, "v40@0:8@16@24@?32") ||
                !class_addMethod(
                    delegate_class,
                    sel_registerName("userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:"),
                    (IMP)pcn_did_receive, "v40@0:8@16@24@?32")) {
                objc_disposeClassPair(delegate_class);
                goto done;
            }
            objc_registerClassPair(delegate_class);
            pcn_delegate_class = delegate_class;
        }
        id created = class_createInstance(pcn_delegate_class, 0);
        if (!created) goto done;
        created = pcn_msg0(created, "init");
        if (!created) goto done;
        pcn_delegate = created;
    }

    if (!pcn_category) {
        id empty = pcn_msg0((id)objc_getClass("NSArray"), "array");
        id category_id = pcn_string_from_utf8(
            (const uint8_t *)PCN_CATEGORY_ID, (uint64_t)strlen(PCN_CATEGORY_ID));
        id category = (empty && category_id)
            ? ((id (*)(id, SEL, id, id, id, unsigned long))objc_msgSend)(
                  (id)category_class,
                  sel_registerName("categoryWithIdentifier:actions:intentIdentifiers:options:"),
                  category_id, empty, empty, 1UL)
            : (id)0;
        if (category_id) CFRelease((CFStringRef)category_id);
        if (!category) goto done;
        category = pcn_msg0(category, "retain");
        pcn_category = category;
    }

    if (center != pcn_center) {
        center = pcn_msg0(center, "retain");
        pcn_center = center;
    }
    if (!current_delegate) {
        pcn_send1(pcn_center, "setDelegate:", pcn_delegate);
        if (pcn_msg0(pcn_center, "delegate") != pcn_delegate) goto done;
    }
    ok = 1;
done:
    pcn_send0(pool, "drain");
    return ok;
}

static int pcn_os_request_settings(uint64_t generation) {
    if (!pcn_center) return 0;
    if (!pcn_responds(pcn_center, "getNotificationSettingsWithCompletionHandler:")) return 0;
    uint64_t captured = generation;
    void (^done)(id) = ^(id settings) {
        id pool = pcn_autorelease_pool();
        int known = 0;
        long status = 0;
        if (settings && pcn_responds(settings, "authorizationStatus")) {
            status = ((long (*)(id, SEL))objc_msgSend)(
                settings, sel_registerName("authorizationStatus"));
            known = 1;
        }
        pcn_settings_returned(captured, known, status);
        pcn_send0(pool, "drain");
    };
    ((void (*)(id, SEL, void (^)(id)))objc_msgSend)(
        pcn_center, sel_registerName("getNotificationSettingsWithCompletionHandler:"), done);
    return 1;
}

static int pcn_os_ask(PcnHeld *held) {
    if (!pcn_center) return 0;
    if (!pcn_responds(pcn_center, "requestAuthorizationWithOptions:completionHandler:")) return 0;
    void (^done)(BOOL, id) = ^(BOOL granted, id error) {
        (void)error;
        id pool = pcn_autorelease_pool();
        pcn_permission_returned(held, granted ? 1 : 0);
        pcn_send0(pool, "drain");
    };
    ((void (*)(id, SEL, unsigned long, void (^)(BOOL, id)))objc_msgSend)(
        pcn_center, sel_registerName("requestAuthorizationWithOptions:completionHandler:"),
        (unsigned long)(PCN_ASK_SOUND | PCN_ASK_ALERT), done);
    return 1;
}

static int pcn_os_begin_categories(uint64_t generation) {
    if (!pcn_center) return 0;
    if (!pcn_responds(pcn_center, "getNotificationCategoriesWithCompletionHandler:")) return 0;
    uint64_t captured = generation;
    void (^done)(id) = ^(id categories) {
        id pool = pcn_autorelease_pool();
        if (pcn_generation_live(captured)) {
            int installed = pcn_install_category(categories);
            pcn_categories_returned(captured, installed);
        }
        pcn_send0(pool, "drain");
    };
    ((void (*)(id, SEL, void (^)(id)))objc_msgSend)(
        pcn_center, sel_registerName("getNotificationCategoriesWithCompletionHandler:"), done);
    return 1;
}

static int pcn_os_submit(uint64_t serial, const uint8_t *title, uint64_t title_len,
                         const uint8_t *body, uint64_t body_len, uint32_t sound) {
    if (!pcn_center || !pcn_delegate) return 0;
    if (!pcn_responds(pcn_center, "addNotificationRequest:withCompletionHandler:")) return 0;
    if (pcn_msg0(pcn_center, "delegate") != pcn_delegate) return 0;

    char idbuf[PCN_ID_BYTES];
    pcn_make_id(serial, idbuf);
    id pool = pcn_autorelease_pool();
    int ok = 0;
    id title_string = pcn_string_from_utf8(title, title_len);
    id body_string = pcn_string_from_utf8(body, body_len);
    id content = (id)0;
    id request = (id)0;
    id identifier = (id)0;
    id category_id = (id)0;
    id sound_object = (id)0;
    int prepared = 0;

    if (title_string && body_string) {
        Class content_class = objc_getClass("UNMutableNotificationContent");
        if (content_class) {
            content = pcn_msg0(pcn_msg0((id)content_class, "alloc"), "init");
        }
    }
    if (content) {
        identifier = pcn_string_from_utf8((const uint8_t *)idbuf, (uint64_t)strlen(idbuf));
        category_id = pcn_string_from_utf8(
            (const uint8_t *)PCN_CATEGORY_ID, (uint64_t)strlen(PCN_CATEGORY_ID));
        if (identifier && category_id) {
            pcn_send1(content, "setTitle:", title_string);
            pcn_send1(content, "setBody:", body_string);
            pcn_send1(content, "setCategoryIdentifier:", category_id);
            if (sound) {
                id sound_class = (id)objc_getClass("UNNotificationSound");
                if (sound_class && pcn_responds(sound_class, "defaultSound")) {
                    sound_object = pcn_msg0(sound_class, "defaultSound");
                }
                if (sound_object) {
                    pcn_send1(content, "setSound:", sound_object);
                    prepared = 1;
                }
            } else {
                pcn_send1(content, "setSound:", (id)0);
                prepared = 1;
            }
        }
    }
    if (prepared) {
        id request_class = (id)objc_getClass("UNNotificationRequest");
        if (request_class && pcn_responds(request_class, "requestWithIdentifier:content:trigger:")) {
            request = ((id (*)(id, SEL, id, id, id))objc_msgSend)(
                request_class, sel_registerName("requestWithIdentifier:content:trigger:"),
                identifier, content, (id)0);
        }
    }
    if (request) {
        uint64_t captured = serial;
        void (^done)(id) = ^(id error) {
            id inner = pcn_autorelease_pool();
            pcn_add_completed(captured, error != (id)0);
            pcn_send0(inner, "drain");
        };
        ((void (*)(id, SEL, id, void (^)(id)))objc_msgSend)(
            pcn_center, sel_registerName("addNotificationRequest:withCompletionHandler:"),
            request, done);
        ok = 1;
    }

    if (content) pcn_send0(content, "release");
    if (title_string) CFRelease((CFStringRef)title_string);
    if (body_string) CFRelease((CFStringRef)body_string);
    if (identifier) CFRelease((CFStringRef)identifier);
    if (category_id) CFRelease((CFStringRef)category_id);
    pcn_send0(pool, "drain");
    return ok;
}

static void pcn_os_remove_many(const char *const *ids, size_t count) {
    if (!pcn_center || !ids || count == 0) return;
    id pool = pcn_autorelease_pool();
    Class array_class = objc_getClass("NSMutableArray");
    id array = array_class ? pcn_msg0((id)array_class, "array") : (id)0;
    if (array) {
        size_t added = 0;
        for (size_t i = 0; i < count; ++i) {
            if (!ids[i] || !*ids[i]) continue;
            id item = pcn_string_from_utf8(
                (const uint8_t *)ids[i], (uint64_t)strlen(ids[i]));
            if (!item) continue;
            pcn_send1(array, "addObject:", item);
            CFRelease((CFStringRef)item);
            added++;
        }
        if (added && pcn_responds(pcn_center, "removeDeliveredNotificationsWithIdentifiers:")) {
            pcn_send1(pcn_center, "removeDeliveredNotificationsWithIdentifiers:", array);
        }
        if (added && pcn_responds(pcn_center, "removePendingNotificationRequestsWithIdentifiers:")) {
            pcn_send1(pcn_center, "removePendingNotificationRequestsWithIdentifiers:", array);
        }
    }
    pcn_send0(pool, "drain");
}

static void pcn_os_shutdown(void) {
    if (!pcn_center || !pcn_delegate) return;
    if (pcn_msg0(pcn_center, "delegate") == pcn_delegate) {
        pcn_send1(pcn_center, "setDelegate:", (id)0);
    }
}
#endif
