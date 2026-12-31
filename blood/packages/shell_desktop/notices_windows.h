/*
 * Windows 10+ x86_64 native toast adapter.
 *
 * Included by the parent C bridge after notification.h under _WIN32. This
 * file intentionally does not include notification.h. It defines only the
 * four pc_notice_* entry points; every other symbol is static.
 *
 * The adapter owns one bounded table of 64 numeric tickets. It reads an
 * existing AppUserModelID (packaged identity or the process-local explicit
 * AUMID) and never creates a shortcut, writes the registry, changes the OS
 * notification setting, subclasses another window, logs notification text,
 * or launches a shell command. Text is untrusted display content: it is
 * decoded as UTF-8, invalid bytes/embedded NUL/illegal XML controls become
 * U+FFFD, and &, < and > are XML-escaped before building the plain-text
 * ToastGeneric XML. No launch/arguments attribute is emitted.
 */
#ifndef PC_NOTICE_WINDOWS_INC
#define PC_NOTICE_WINDOWS_INC

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if defined(PC_NOTICE_WINDOWS_TEST)
/* Unit tests provide the completion sink and mocked backend after inclusion. */
extern void pc_notice_complete(uint64_t host, uint64_t ident, uint32_t clicked);
#else
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <objbase.h>
#include <hstring.h>
#include <roapi.h>
#include <appmodel.h>
#include <shobjidl_core.h>
#include <windows.foundation.h>
#include <windows.data.xml.dom.h>
#include <windows.ui.notifications.h>
#endif

enum {
    PC_NOTICE_SLOT_LIMIT = 64,
    PC_NOTICE_TITLE_MAX_BYTES = 16384,
    PC_NOTICE_BODY_MAX_BYTES = 65536,
    PC_NOTICE_XML_UNIT_CAP = 1048576
};

_Static_assert(PC_NOTICE_SLOT_LIMIT == 64, "bounded ticket retention");
_Static_assert(PC_NOTICE_TITLE_MAX_BYTES <= PC_NOTICE_XML_UNIT_CAP, "title cap");
_Static_assert(PC_NOTICE_BODY_MAX_BYTES <= PC_NOTICE_XML_UNIT_CAP, "body cap");
_Static_assert(sizeof(uint16_t) == 2, "UTF-16 code units are 16 bits");

/* ------------------------------------------------------------------------- */
/* Pure UTF-8 -> sanitized, XML-escaped UTF-16 toast XML builder.             */
/* ------------------------------------------------------------------------- */

typedef struct NoticeXmlBuf {
    uint16_t *units;
    size_t len;
    size_t cap;
} NoticeXmlBuf;

static int notice_xml_reserve(NoticeXmlBuf *b, size_t add) {
    size_t need;
    size_t cap;
    uint16_t *next;
    if (!b || add > (size_t)PC_NOTICE_XML_UNIT_CAP - b->len) return 0;
    need = b->len + add;
    if (need <= b->cap) return 1;
    cap = b->cap ? b->cap : 256;
    while (cap < need) {
        if (cap > (size_t)PC_NOTICE_XML_UNIT_CAP / 2) {
            cap = (size_t)PC_NOTICE_XML_UNIT_CAP;
            break;
        }
        cap *= 2;
    }
    if (cap < need) return 0;
    next = (uint16_t *)realloc(b->units, cap * sizeof(uint16_t));
    if (!next) return 0;
    b->units = next;
    b->cap = cap;
    return 1;
}

static int notice_xml_append(NoticeXmlBuf *b, const uint16_t *units, size_t count) {
    if (!b || (!units && count)) return 0;
    if (!notice_xml_reserve(b, count)) return 0;
    if (count) memcpy(b->units + b->len, units, count * sizeof(uint16_t));
    b->len += count;
    return 1;
}

/* Literal skeleton fragments are ASCII only. */
static int notice_xml_append_ascii(NoticeXmlBuf *b, const char *text) {
    size_t i;
    if (!b || !text) return 0;
    for (i = 0; text[i]; ++i) {
        uint16_t unit = (uint16_t)(unsigned char)text[i];
        if (!notice_xml_append(b, &unit, 1)) return 0;
    }
    return 1;
}

/* Strict UTF-8 decoder: invalid lead/continuation sequences, overlongs,
   surrogates and > U+10FFFF become U+FFFD while consuming at least one byte
   so malformed input can never loop, truncate on an embedded NUL, or read
   past the supplied length. */
static uint32_t notice_utf8_next(const uint8_t *bytes, size_t len, size_t *pos) {
    size_t i = *pos;
    uint8_t b0 = bytes[i++];
    uint32_t cp;
    uint32_t min_cp;
    size_t need;
    size_t k;
    if (b0 < 0x80u) {
        *pos = i;
        return (uint32_t)b0;
    }
    if (b0 >= 0xC2u && b0 <= 0xDFu) {
        cp = (uint32_t)(b0 & 0x1Fu);
        need = 1;
        min_cp = 0x80u;
    } else if (b0 >= 0xE0u && b0 <= 0xEFu) {
        cp = (uint32_t)(b0 & 0x0Fu);
        need = 2;
        min_cp = 0x800u;
    } else if (b0 >= 0xF0u && b0 <= 0xF4u) {
        cp = (uint32_t)(b0 & 0x07u);
        need = 3;
        min_cp = 0x10000u;
    } else {
        *pos = i;
        return 0xFFFDu;
    }
    if (len - i < need) {
        *pos = i;
        return 0xFFFDu;
    }
    for (k = 0; k < need; ++k) {
        uint8_t b = bytes[i + k];
        if ((b & 0xC0u) != 0x80u) {
            *pos = i;
            return 0xFFFDu;
        }
        cp = (cp << 6) | (uint32_t)(b & 0x3Fu);
    }
    if (cp < min_cp || cp > 0x10FFFFu || (cp >= 0xD800u && cp <= 0xDFFFu)) {
        *pos = i;
        return 0xFFFDu;
    }
    *pos = i + need;
    return cp;
}

static uint32_t notice_xml_safe_cp(uint32_t cp) {
    if (cp == 0x09u || cp == 0x0Au || cp == 0x0Du) return cp;
    if (cp < 0x20u) return 0xFFFDu;
    if (cp >= 0xD800u && cp <= 0xDFFFu) return 0xFFFDu;
    if (cp == 0xFFFEu || cp == 0xFFFFu) return 0xFFFDu;
    if (cp > 0x10FFFFu) return 0xFFFDu;
    return cp;
}

static int notice_xml_append_cp(NoticeXmlBuf *b, uint32_t cp) {
    if (cp == '&') return notice_xml_append_ascii(b, "&amp;");
    if (cp == '<') return notice_xml_append_ascii(b, "&lt;");
    if (cp == '>') return notice_xml_append_ascii(b, "&gt;");
    if (cp >= 0x10000u) {
        uint16_t pair[2];
        cp -= 0x10000u;
        pair[0] = (uint16_t)(0xD800u + (cp >> 10));
        pair[1] = (uint16_t)(0xDC00u + (cp & 0x3FFu));
        return notice_xml_append(b, pair, 2);
    }
    {
        uint16_t unit = (uint16_t)cp;
        return notice_xml_append(b, &unit, 1);
    }
}

static int notice_xml_append_text(NoticeXmlBuf *b, const uint8_t *bytes, size_t len) {
    size_t i = 0;
    if (len && !bytes) return 0;
    while (i < len) {
        uint32_t cp = notice_utf8_next(bytes, len, &i);
        cp = notice_xml_safe_cp(cp);
        if (!notice_xml_append_cp(b, cp)) return 0;
    }
    return 1;
}

static int notice_build_xml(const uint8_t *title, uint64_t title_len,
                            const uint8_t *body, uint64_t body_len,
                            uint32_t sound, uint16_t **out_units,
                            size_t *out_len) {
    NoticeXmlBuf b;
    if (!out_units || !out_len) return 0;
    *out_units = NULL;
    *out_len = 0;
    if ((title_len && !title) || (body_len && !body)) return 0;
    if (title_len > (uint64_t)PC_NOTICE_TITLE_MAX_BYTES) return 0;
    if (body_len > (uint64_t)PC_NOTICE_BODY_MAX_BYTES) return 0;
    memset(&b, 0, sizeof(b));
    if (!notice_xml_append_ascii(&b,
            "<toast activationType=\"foreground\" duration=\"short\"><visual>"
            "<binding template=\"ToastGeneric\">")) goto fail;
    if (title_len) {
        if (!notice_xml_append_ascii(&b, "<text>") ||
            !notice_xml_append_text(&b, title, (size_t)title_len) ||
            !notice_xml_append_ascii(&b, "</text>")) goto fail;
    }
    if (body_len) {
        if (!notice_xml_append_ascii(&b, "<text>") ||
            !notice_xml_append_text(&b, body, (size_t)body_len) ||
            !notice_xml_append_ascii(&b, "</text>")) goto fail;
    }
    if (!title_len && !body_len) {
        if (!notice_xml_append_ascii(&b, "<text></text>")) goto fail;
    }
    if (!notice_xml_append_ascii(&b, "</binding></visual>")) goto fail;
    /* The OS is silent unless the caller explicitly requested sound. */
    if (!sound) {
        if (!notice_xml_append_ascii(&b, "<audio silent=\"true\"/>")) goto fail;
    }
    if (!notice_xml_append_ascii(&b, "</toast>")) goto fail;
    if (!notice_xml_reserve(&b, 1)) goto fail;
    b.units[b.len] = 0;
    *out_units = b.units;
    *out_len = b.len;
    return 1;
fail:
    free(b.units);
    return 0;
}

/* ------------------------------------------------------------------------- */
/* Lifecycle state machine, shared with the mocked test build.                */
/* ------------------------------------------------------------------------- */

#if defined(PC_NOTICE_WINDOWS_TEST)
static void notice_lock_acquire(void) {}
static void notice_lock_release(void) {}
#else
static SRWLOCK g_notice_lock = SRWLOCK_INIT;
static void notice_lock_acquire(void) { AcquireSRWLockExclusive(&g_notice_lock); }
static void notice_lock_release(void) { ReleaseSRWLockExclusive(&g_notice_lock); }
#endif

enum {
    NOTICE_TICKET_FREE = 0,
    NOTICE_TICKET_SUBMITTING = 1,
    NOTICE_TICKET_ACTIVE = 2,
    NOTICE_TICKET_COMPLETED = 3
};

typedef struct NoticeTicket {
    uint64_t serial;
    uint64_t ident;
    uint32_t state;
    uint32_t early_seen;
    uint32_t early_clicked;
} NoticeTicket;

static NoticeTicket g_notice_tickets[PC_NOTICE_SLOT_LIMIT];
static uint64_t g_notice_next_serial;
static uint64_t g_notice_host;
static uint32_t g_notice_ready;

/* Implemented by the real WinRT backend below, or by the test translation unit
   when PC_NOTICE_WINDOWS_TEST is defined. */
static int notice_backend_setup(uint64_t host);
static void notice_backend_shutdown(void);
static int notice_backend_show(uint64_t serial, const uint16_t *xml, size_t xml_len);
static void notice_backend_clear(uint64_t serial, int hide);
static void notice_backend_wake(void);

static void notice_clear_ticket(NoticeTicket *ticket) {
    memset(ticket, 0, sizeof(*ticket));
}

static int notice_find_serial_locked(uint64_t serial) {
    int i;
    if (!serial) return -1;
    for (i = 0; i < PC_NOTICE_SLOT_LIMIT; ++i) {
        if (g_notice_tickets[i].state != NOTICE_TICKET_FREE &&
            g_notice_tickets[i].serial == serial) return i;
    }
    return -1;
}

static uint64_t notice_alloc_serial_locked(void) {
    for (;;) {
        uint64_t serial = g_notice_next_serial + 1u;
        int used = 0;
        int i;
        if (!serial) serial = 1u;
        g_notice_next_serial = serial;
        for (i = 0; i < PC_NOTICE_SLOT_LIMIT; ++i) {
            if (g_notice_tickets[i].state != NOTICE_TICKET_FREE &&
                g_notice_tickets[i].serial == serial) {
                used = 1;
                break;
            }
        }
        if (!used) return serial;
    }
}

/* UI-thread cleanup of tickets whose completion event was already delivered.
   Never called from an OS callback thread. */
static void notice_reap_on_ui(void) {
    NoticeTicket done[PC_NOTICE_SLOT_LIMIT];
    size_t count = 0;
    size_t i;
    memset(done, 0, sizeof(done));
    notice_lock_acquire();
    for (i = 0; i < (size_t)PC_NOTICE_SLOT_LIMIT; ++i) {
        if (g_notice_tickets[i].state == NOTICE_TICKET_COMPLETED &&
            g_notice_tickets[i].serial) {
            done[count++] = g_notice_tickets[i];
            notice_clear_ticket(&g_notice_tickets[i]);
        }
    }
    notice_lock_release();
    for (i = 0; i < count; ++i) {
        notice_backend_clear(done[i].serial, 0);
    }
}

/* Thread-safe OS event sink. Duplicate/stale/dismissed-after-activated
   callbacks are dropped; each successfully submitted ticket produces at most
   one completion. A callback that arrives while show() is still submitting is
   deferred until show() knows whether the ticket was accepted. */
static void notice_os_event(uint64_t serial, uint32_t clicked) {
    uint64_t host = 0;
    uint64_t ident = 0;
    uint32_t clicked_out = 0;
    uint32_t deliver = 0;
    int index;
    if (!serial) return;
    notice_lock_acquire();
    if (g_notice_ready) {
        index = notice_find_serial_locked(serial);
        if (index >= 0) {
            NoticeTicket *ticket = &g_notice_tickets[index];
            if (ticket->state == NOTICE_TICKET_SUBMITTING) {
                if (!ticket->early_seen) {
                    ticket->early_seen = 1;
                    ticket->early_clicked = clicked ? 1u : 0u;
                }
            } else if (ticket->state == NOTICE_TICKET_ACTIVE) {
                ticket->state = NOTICE_TICKET_COMPLETED;
                host = g_notice_host;
                ident = ticket->ident;
                clicked_out = clicked ? 1u : 0u;
                deliver = 1;
            }
        }
    }
    notice_lock_release();
    if (deliver) {
        pc_notice_complete(host, ident, clicked_out);
        notice_backend_wake();
    }
}

uint32_t pc_notice_setup(uint64_t host) {
    uint32_t result;
    notice_lock_acquire();
    if (g_notice_ready) {
        result = (g_notice_host == host) ? 1u : 0u;
        notice_lock_release();
        return result;
    }
    notice_lock_release();
    if (!notice_backend_setup(host)) return 0;
    notice_lock_acquire();
    if (g_notice_ready) {
        /* Contract is one UI thread; keep the first client if ever raced. */
        result = (g_notice_host == host) ? 1u : 0u;
        notice_lock_release();
        return result;
    }
    g_notice_host = host;
    g_notice_ready = 1;
    notice_lock_release();
    return 1;
}

uint32_t pc_notice_show(uint64_t ident, const uint8_t *title, uint64_t title_len,
                        const uint8_t *body, uint64_t body_len, uint32_t sound) {
    uint16_t *xml = NULL;
    size_t xml_len = 0;
    uint64_t serial = 0;
    int index = -1;
    int accepted;
    int i;
    uint32_t ready;
    uint64_t done_host = 0;
    uint64_t done_ident = 0;
    uint32_t done_clicked = 0;
    uint32_t deliver = 0;

    /* Parent handles sound-only id zero events separately. */
    if (!ident) return 0;
    if ((title_len && !title) || (body_len && !body)) return 0;
    if (title_len > (uint64_t)PC_NOTICE_TITLE_MAX_BYTES) return 0;
    if (body_len > (uint64_t)PC_NOTICE_BODY_MAX_BYTES) return 0;

    notice_lock_acquire();
    ready = g_notice_ready;
    notice_lock_release();
    if (!ready) return 0;
    if (!notice_build_xml(title, title_len, body, body_len, sound, &xml, &xml_len)) {
        return 0;
    }

    notice_reap_on_ui();

    notice_lock_acquire();
    if (g_notice_ready) {
        int duplicate = 0;
        int free_index = -1;
        for (i = 0; i < PC_NOTICE_SLOT_LIMIT; ++i) {
            if (g_notice_tickets[i].state != NOTICE_TICKET_FREE) {
                if (g_notice_tickets[i].ident == ident) duplicate = 1;
            } else if (free_index < 0) {
                free_index = i;
            }
        }
        if (!duplicate && free_index >= 0) {
            serial = notice_alloc_serial_locked();
            index = free_index;
            notice_clear_ticket(&g_notice_tickets[index]);
            g_notice_tickets[index].serial = serial;
            g_notice_tickets[index].ident = ident;
            g_notice_tickets[index].state = NOTICE_TICKET_SUBMITTING;
        }
    }
    notice_lock_release();
    if (index < 0) {
        free(xml);
        return 0;
    }

    accepted = notice_backend_show(serial, xml, xml_len);
    free(xml);
    if (!accepted) {
        notice_lock_acquire();
        if (g_notice_tickets[index].serial == serial &&
            g_notice_tickets[index].state == NOTICE_TICKET_SUBMITTING) {
            notice_clear_ticket(&g_notice_tickets[index]);
        }
        notice_lock_release();
        return 0;
    }

    notice_lock_acquire();
    if (g_notice_tickets[index].serial == serial &&
        g_notice_tickets[index].state == NOTICE_TICKET_SUBMITTING) {
        if (g_notice_tickets[index].early_seen) {
            g_notice_tickets[index].state = NOTICE_TICKET_COMPLETED;
            done_host = g_notice_host;
            done_ident = g_notice_tickets[index].ident;
            done_clicked = g_notice_tickets[index].early_clicked;
            deliver = 1;
        } else {
            g_notice_tickets[index].state = NOTICE_TICKET_ACTIVE;
        }
    }
    notice_lock_release();
    if (deliver) {
        pc_notice_complete(done_host, done_ident, done_clicked);
        notice_backend_wake();
    }
    return 1;
}

void pc_notice_close(uint64_t ident) {
    uint64_t serial = 0;
    int hide = 0;
    int i;
    if (!ident) return;
    notice_reap_on_ui();
    notice_lock_acquire();
    for (i = 0; i < PC_NOTICE_SLOT_LIMIT; ++i) {
        NoticeTicket *ticket = &g_notice_tickets[i];
        if (ticket->state != NOTICE_TICKET_FREE && ticket->ident == ident) {
            serial = ticket->serial;
            hide = (ticket->state != NOTICE_TICKET_COMPLETED) ? 1 : 0;
            notice_clear_ticket(ticket);
            break;
        }
    }
    notice_lock_release();
    if (serial) notice_backend_clear(serial, hide);
}

void pc_notice_shutdown(void) {
    NoticeTicket done[PC_NOTICE_SLOT_LIMIT];
    size_t count = 0;
    size_t i;
    int was_ready = 0;
    memset(done, 0, sizeof(done));
    notice_lock_acquire();
    if (g_notice_ready) {
        was_ready = 1;
        g_notice_ready = 0;
        g_notice_host = 0;
        for (i = 0; i < (size_t)PC_NOTICE_SLOT_LIMIT; ++i) {
            if (g_notice_tickets[i].state != NOTICE_TICKET_FREE) {
                done[count++] = g_notice_tickets[i];
                notice_clear_ticket(&g_notice_tickets[i]);
            }
        }
    }
    notice_lock_release();
    if (!was_ready) return;
    for (i = 0; i < count; ++i) {
        notice_backend_clear(done[i].serial,
                             done[i].state != NOTICE_TICKET_COMPLETED);
    }
    notice_backend_shutdown();
}

/* ------------------------------------------------------------------------- */
/* Real Windows 10+ WinRT toast backend.                                      */
/* ------------------------------------------------------------------------- */

#if !defined(PC_NOTICE_WINDOWS_TEST)
_Static_assert(sizeof(WCHAR) == 2, "Windows WCHAR must be UTF-16");

enum {
    NOTICE_WIN_EVENT_ACTIVATED = 1,
    NOTICE_WIN_EVENT_DISMISSED = 2,
    NOTICE_WIN_EVENT_FAILED = 3
};

#define PC_NOTICE_WAKE_MESSAGE ((UINT)(WM_APP + 0x4E54u))

/* IAgileObject marker: handler objects are thread-safe (Interlocked refcount,
   lifecycle lock), so accepting this IID lets COM call them from any apartment
   without inventing a proxy. */
typedef __x_ABI_CWindows_CUI_CNotifications_CIToastNotification NoticeWinToast;
typedef __x_ABI_CWindows_CUI_CNotifications_CIToastNotifier NoticeWinNotifier;
typedef __x_ABI_CWindows_CUI_CNotifications_CIToastNotificationFactory NoticeWinToastFactory;
typedef __x_ABI_CWindows_CUI_CNotifications_CIToastNotificationManagerStatics NoticeWinToastManagerStatics;
typedef __x_ABI_CWindows_CData_CXml_CDom_CIXmlDocument NoticeWinXmlDoc;
typedef __x_ABI_CWindows_CData_CXml_CDom_CIXmlDocumentIO NoticeWinXmlDocIO;

static const GUID notice_iid_agile_object = {
    0x94ea2b94, 0xe9cc, 0x49e0,
    { 0xc0, 0xff, 0xee, 0x64, 0xca, 0x8f, 0x5b, 0x90 }
};
static const GUID notice_iid_xml_doc = {
    0xf7f3a506, 0x1e87, 0x42d6, { 0xbc, 0xfb, 0xb8, 0xc8, 0x09, 0xfa, 0x54, 0x94 }
};
static const GUID notice_iid_xml_doc_io = {
    0x6cd0e74e, 0xee65, 0x4489, { 0x9e, 0xbf, 0xca, 0x43, 0xe8, 0x7b, 0xa6, 0x37 }
};
static const GUID notice_iid_toast_manager_statics = {
    0x50ac103f, 0xd235, 0x4598, { 0xbb, 0xef, 0x98, 0xfe, 0x4d, 0x1a, 0x3a, 0xd4 }
};
static const GUID notice_iid_toast_factory = {
    0x04124b20, 0x82c6, 0x4229, { 0xb1, 0x09, 0xfd, 0x9e, 0xd4, 0x66, 0x2b, 0x53 }
};
static const GUID notice_iid_toast_activated = {
    0xab54de2d, 0x97d9, 0x5528, { 0xb6, 0xad, 0x10, 0x5a, 0xfe, 0x15, 0x65, 0x30 }
};
static const GUID notice_iid_toast_dismissed = {
    0x61c2402f, 0x0ed0, 0x5a18, { 0xab, 0x69, 0x59, 0xf4, 0xaa, 0x99, 0xa3, 0x68 }
};
static const GUID notice_iid_toast_failed = {
    0x95e3e803, 0xc969, 0x5e3a, { 0x97, 0x53, 0xea, 0x2a, 0xd2, 0x2a, 0x9a, 0x33 }
};

typedef struct NoticeWinHandlerVtbl {
    HRESULT (STDMETHODCALLTYPE *query_interface)(void *self, REFIID riid, void **out);
    ULONG (STDMETHODCALLTYPE *add_ref)(void *self);
    ULONG (STDMETHODCALLTYPE *release)(void *self);
    HRESULT (STDMETHODCALLTYPE *invoke)(void *self, void *sender, void *args);
} NoticeWinHandlerVtbl;

typedef struct NoticeWinHandler {
    const NoticeWinHandlerVtbl *vtable;
    volatile LONG refs;
    uint64_t serial;
    uint32_t kind;
} NoticeWinHandler;

typedef struct NoticeWinTicket {
    uint64_t serial;
    NoticeWinToast *toast;
    NoticeWinHandler *activated;
    NoticeWinHandler *dismissed;
    NoticeWinHandler *failed;
    EventRegistrationToken activated_token;
    EventRegistrationToken dismissed_token;
    EventRegistrationToken failed_token;
    unsigned has_activated;
    unsigned has_dismissed;
    unsigned has_failed;
} NoticeWinTicket;

static NoticeWinTicket g_win_tickets[PC_NOTICE_SLOT_LIMIT];
static NoticeWinNotifier *g_win_notifier = NULL;
static NoticeWinToastFactory *g_win_factory = NULL;
static HWND g_win_window = NULL;
static int g_win_class_ready = 0;
static int g_win_com_owned = 0;

static int notice_iid_eq(REFIID riid, const GUID *expected) {
    return riid && expected && memcmp(riid, expected, sizeof(GUID)) == 0;
}

static HRESULT STDMETHODCALLTYPE notice_win_handler_qi(void *selfp, REFIID riid,
                                                       void **out) {
    NoticeWinHandler *self = (NoticeWinHandler *)selfp;
    int supported = 0;
    if (!out) return E_POINTER;
    *out = NULL;
    if (!self || !riid) return E_NOINTERFACE;
    if (notice_iid_eq(riid, &IID_IUnknown) ||
        notice_iid_eq(riid, &notice_iid_agile_object)) {
        supported = 1;
    } else if (self->kind == NOTICE_WIN_EVENT_ACTIVATED &&
               notice_iid_eq(riid, &notice_iid_toast_activated)) {
        supported = 1;
    } else if (self->kind == NOTICE_WIN_EVENT_DISMISSED &&
               notice_iid_eq(riid, &notice_iid_toast_dismissed)) {
        supported = 1;
    } else if (self->kind == NOTICE_WIN_EVENT_FAILED &&
               notice_iid_eq(riid, &notice_iid_toast_failed)) {
        supported = 1;
    }
    if (!supported) return E_NOINTERFACE;
    (void)InterlockedIncrement(&self->refs);
    *out = (void *)self;
    return S_OK;
}

static ULONG STDMETHODCALLTYPE notice_win_handler_add_ref(void *selfp) {
    NoticeWinHandler *self = (NoticeWinHandler *)selfp;
    if (!self) return 0;
    return (ULONG)InterlockedIncrement(&self->refs);
}

static ULONG STDMETHODCALLTYPE notice_win_handler_release(void *selfp) {
    NoticeWinHandler *self = (NoticeWinHandler *)selfp;
    LONG remaining;
    if (!self) return 0;
    remaining = InterlockedDecrement(&self->refs);
    if (remaining == 0) free(self);
    return (ULONG)remaining;
}

static HRESULT STDMETHODCALLTYPE notice_win_handler_invoke(void *selfp, void *sender,
                                                           void *args) {
    NoticeWinHandler *self = (NoticeWinHandler *)selfp;
    (void)sender;
    (void)args;
    if (!self) return S_OK;
    notice_os_event(self->serial,
                    self->kind == NOTICE_WIN_EVENT_ACTIVATED ? 1u : 0u);
    return S_OK;
}

static const NoticeWinHandlerVtbl notice_win_handler_vtbl = {
    notice_win_handler_qi,
    notice_win_handler_add_ref,
    notice_win_handler_release,
    notice_win_handler_invoke
};

static NoticeWinHandler *notice_win_handler_alloc(uint64_t serial, uint32_t kind) {
    NoticeWinHandler *handler = (NoticeWinHandler *)calloc(1, sizeof(*handler));
    if (!handler) return NULL;
    handler->vtable = &notice_win_handler_vtbl;
    handler->refs = 1;
    handler->serial = serial;
    handler->kind = kind;
    return handler;
}

static void notice_win_handler_drop(NoticeWinHandler **handler) {
    if (handler && *handler) {
        (void)notice_win_handler_release(*handler);
        *handler = NULL;
    }
}

static int notice_win_hstring(const WCHAR *text, size_t chars, HSTRING *out) {
    if (!out) return 0;
    *out = NULL;
    if (!text || chars > 0xFFFFFFFFu) return 0;
    return SUCCEEDED(WindowsCreateString(text, (UINT32)chars, out));
}

static int notice_win_hstring_literal(const WCHAR *text, HSTRING *out) {
    size_t n = 0;
    if (!text) return 0;
    while (text[n]) ++n;
    return notice_win_hstring(text, n, out);
}

static size_t notice_win_wlen_bounded(const WCHAR *text, size_t max_chars) {
    size_t n = 0;
    if (!text) return 0;
    while (n < max_chars && text[n]) ++n;
    return n;
}

static WCHAR *notice_win_copy_identity(const WCHAR *source, size_t max_chars,
                                       size_t *out_len) {
    size_t n;
    WCHAR *copy;
    if (!source) return NULL;
    n = notice_win_wlen_bounded(source, max_chars);
    if (n == 0 || n >= max_chars || n > 256) return NULL;
    copy = (WCHAR *)malloc((n + 1) * sizeof(WCHAR));
    if (!copy) return NULL;
    memcpy(copy, source, n * sizeof(WCHAR));
    copy[n] = 0;
    if (out_len) *out_len = n;
    return copy;
}

/* Read-only identity discovery: packaged AUMID or the process-local explicit
   AUMID. Never creates shortcuts, registry keys, or changes the process ID. */
static WCHAR *notice_win_read_identity(size_t *out_len) {
    WCHAR *found = NULL;
    UINT32 needed = 0;
    LONG rc = GetCurrentApplicationUserModelId(&needed, NULL);
    if (rc == ERROR_INSUFFICIENT_BUFFER && needed > 0 && needed <= 257) {
        /* One extra slot keeps both length-including-NUL and
           length-excluding-NUL SDK behaviors in bounds. */
        WCHAR *buffer = (WCHAR *)calloc((size_t)needed + 1, sizeof(WCHAR));
        if (buffer) {
            UINT32 got = needed + 1;
            rc = GetCurrentApplicationUserModelId(&got, buffer);
            if (rc == ERROR_SUCCESS && got > 0 && got <= needed + 1) {
                found = notice_win_copy_identity(buffer, (size_t)needed + 1, out_len);
            }
            free(buffer);
        }
    }
    if (!found) {
        PWSTR explicit_id = NULL;
        if (SUCCEEDED(GetCurrentProcessExplicitAppUserModelID(&explicit_id)) &&
            explicit_id) {
            found = notice_win_copy_identity(explicit_id, 257, out_len);
            CoTaskMemFree(explicit_id);
        }
    }
    return found;
}

static int notice_win_make_document(const uint16_t *xml, size_t xml_len,
                                    NoticeWinXmlDoc **out_doc) {
    HSTRING class_name = NULL;
    HSTRING content = NULL;
    IInspectable *instance = NULL;
    NoticeWinXmlDocIO *io = NULL;
    NoticeWinXmlDoc *document = NULL;
    int ok = 0;
    if (!out_doc) return 0;
    *out_doc = NULL;
    if (!xml || !xml_len || xml_len > 0xFFFFFFFFu) return 0;
    if (!notice_win_hstring_literal(L"Windows.Data.Xml.Dom.XmlDocument", &class_name)) {
        goto done;
    }
    if (FAILED(WindowsCreateString((const WCHAR *)(const void *)xml,
                                   (UINT32)xml_len, &content))) {
        goto done;
    }
    if (FAILED(RoActivateInstance(class_name, &instance)) || !instance) goto done;
    if (FAILED(instance->lpVtbl->QueryInterface(instance, &notice_iid_xml_doc_io,
                                                (void **)&io)) || !io) {
        goto done;
    }
    if (FAILED(instance->lpVtbl->QueryInterface(instance, &notice_iid_xml_doc,
                                                (void **)&document)) || !document) {
        goto done;
    }
    if (FAILED(io->lpVtbl->LoadXml(io, content))) {
        if (document) {
            (void)document->lpVtbl->Release(document);
            document = NULL;
        }
        goto done;
    }
    *out_doc = document;
    document = NULL;
    ok = 1;
done:
    if (document) (void)document->lpVtbl->Release(document);
    if (io) (void)io->lpVtbl->Release(io);
    if (instance) (void)instance->lpVtbl->Release(instance);
    if (content) (void)WindowsDeleteString(content);
    if (class_name) (void)WindowsDeleteString(class_name);
    return ok;
}

static void notice_win_release_ticket(NoticeWinTicket *ticket, int hide,
                                      NoticeWinNotifier *notifier) {
    if (ticket->toast) {
        if (ticket->has_activated) {
            (void)ticket->toast->lpVtbl->remove_Activated(ticket->toast,
                                                          ticket->activated_token);
            ticket->has_activated = 0;
        }
        if (ticket->has_dismissed) {
            (void)ticket->toast->lpVtbl->remove_Dismissed(ticket->toast,
                                                          ticket->dismissed_token);
            ticket->has_dismissed = 0;
        }
        if (ticket->has_failed) {
            (void)ticket->toast->lpVtbl->remove_Failed(ticket->toast,
                                                       ticket->failed_token);
            ticket->has_failed = 0;
        }
        if (hide && notifier) {
            (void)notifier->lpVtbl->Hide(notifier, ticket->toast);
        }
        (void)ticket->toast->lpVtbl->Release(ticket->toast);
        ticket->toast = NULL;
    }
    notice_win_handler_drop(&ticket->activated);
    notice_win_handler_drop(&ticket->dismissed);
    notice_win_handler_drop(&ticket->failed);
}

static void notice_backend_clear(uint64_t serial, int hide) {
    int i;
    if (!serial) return;
    for (i = 0; i < PC_NOTICE_SLOT_LIMIT; ++i) {
        if (g_win_tickets[i].serial == serial) {
            NoticeWinTicket ticket = g_win_tickets[i];
            memset(&g_win_tickets[i], 0, sizeof(g_win_tickets[i]));
            notice_win_release_ticket(&ticket, hide, g_win_notifier);
            return;
        }
    }
}

static int notice_backend_show(uint64_t serial, const uint16_t *xml, size_t xml_len) {
    NoticeWinXmlDoc *document = NULL;
    NoticeWinToast *toast = NULL;
    NoticeWinHandler *activated = NULL;
    NoticeWinHandler *dismissed = NULL;
    NoticeWinHandler *failed = NULL;
    EventRegistrationToken activated_token = {0};
    EventRegistrationToken dismissed_token = {0};
    EventRegistrationToken failed_token = {0};
    int has_activated = 0;
    int has_dismissed = 0;
    int has_failed = 0;
    int slot = -1;
    int i;
    HRESULT hr;

    if (!serial || !g_win_notifier || !g_win_factory || !xml || !xml_len) return 0;
    for (i = 0; i < PC_NOTICE_SLOT_LIMIT; ++i) {
        if (g_win_tickets[i].serial == 0) {
            slot = i;
            break;
        }
    }
    if (slot < 0) return 0;
    if (!notice_win_make_document(xml, xml_len, &document)) return 0;
    hr = g_win_factory->lpVtbl->CreateToastNotification(g_win_factory, document,
                                                        &toast);
    (void)document->lpVtbl->Release(document);
    document = NULL;
    if (FAILED(hr) || !toast) goto fail;

    activated = notice_win_handler_alloc(serial, NOTICE_WIN_EVENT_ACTIVATED);
    dismissed = notice_win_handler_alloc(serial, NOTICE_WIN_EVENT_DISMISSED);
    failed = notice_win_handler_alloc(serial, NOTICE_WIN_EVENT_FAILED);
    if (!activated || !dismissed || !failed) goto fail;

    if (FAILED(toast->lpVtbl->add_Activated(toast, (void *)activated,
                                            &activated_token))) {
        goto fail;
    }
    has_activated = 1;
    if (FAILED(toast->lpVtbl->add_Dismissed(toast, (void *)dismissed,
                                            &dismissed_token))) {
        goto fail;
    }
    has_dismissed = 1;
    if (FAILED(toast->lpVtbl->add_Failed(toast, (void *)failed,
                                         &failed_token))) {
        goto fail;
    }
    has_failed = 1;

    hr = g_win_notifier->lpVtbl->Show(g_win_notifier, toast);
    if (FAILED(hr)) goto fail;

    g_win_tickets[slot].serial = serial;
    g_win_tickets[slot].toast = toast;
    g_win_tickets[slot].activated = activated;
    g_win_tickets[slot].dismissed = dismissed;
    g_win_tickets[slot].failed = failed;
    g_win_tickets[slot].activated_token = activated_token;
    g_win_tickets[slot].dismissed_token = dismissed_token;
    g_win_tickets[slot].failed_token = failed_token;
    g_win_tickets[slot].has_activated = 1;
    g_win_tickets[slot].has_dismissed = 1;
    g_win_tickets[slot].has_failed = 1;
    return 1;

fail:
    if (toast) {
        if (has_activated) {
            (void)toast->lpVtbl->remove_Activated(toast, activated_token);
        }
        if (has_dismissed) {
            (void)toast->lpVtbl->remove_Dismissed(toast, dismissed_token);
        }
        if (has_failed) {
            (void)toast->lpVtbl->remove_Failed(toast, failed_token);
        }
        (void)toast->lpVtbl->Release(toast);
    }
    notice_win_handler_drop(&activated);
    notice_win_handler_drop(&dismissed);
    notice_win_handler_drop(&failed);
    return 0;
}

static LRESULT CALLBACK notice_win_window_proc(HWND window, UINT message,
                                               WPARAM wparam, LPARAM lparam) {
    if (message == PC_NOTICE_WAKE_MESSAGE && window == g_win_window) {
        notice_reap_on_ui();
        return 0;
    }
    return DefWindowProcW(window, message, wparam, lparam);
}

static int notice_win_ensure_window(void) {
    WNDCLASSEXW wc;
    if (g_win_window) return 1;
    if (!g_win_class_ready) {
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = notice_win_window_proc;
        wc.hInstance = GetModuleHandleW(NULL);
        wc.lpszClassName = L"PoracodeNoticeDispatchWindow";
        if (!RegisterClassExW(&wc) &&
            GetLastError() != ERROR_CLASS_ALREADY_EXISTS) {
            return 0;
        }
        g_win_class_ready = 1;
    }
    /* Own message-only window: never subclasses the renderer/D3D12 window. */
    g_win_window = CreateWindowExW(0, L"PoracodeNoticeDispatchWindow", L"", 0,
                                   0, 0, 0, 0, HWND_MESSAGE, NULL,
                                   GetModuleHandleW(NULL), NULL);
    return g_win_window != NULL;
}

static void notice_backend_wake(void) {
    HWND window = g_win_window;
    if (window) {
        (void)PostMessageW(window, PC_NOTICE_WAKE_MESSAGE, 0, 0);
    }
}

static int notice_backend_setup(uint64_t host) {
    size_t identity_len = 0;
    WCHAR *identity;
    HSTRING app_id = NULL;
    HSTRING manager_class = NULL;
    HSTRING factory_class = NULL;
    NoticeWinToastManagerStatics *manager = NULL;
    NoticeWinNotifier *notifier = NULL;
    NoticeWinToastFactory *factory = NULL;
    HRESULT hr;
    int com_owned = 0;
    int ok = 0;
    (void)host;

    identity = notice_win_read_identity(&identity_len);
    if (!identity || !identity_len) {
        free(identity);
        return 0;
    }
    hr = RoInitialize(RO_INIT_SINGLETHREADED);
    if (hr == S_OK) {
        com_owned = 1;
    } else if (hr == S_FALSE || hr == RPC_E_CHANGED_MODE) {
        com_owned = 0;
    } else {
        free(identity);
        return 0;
    }
    if (!notice_win_ensure_window()) {
        if (com_owned) RoUninitialize();
        free(identity);
        return 0;
    }
    if (!notice_win_hstring(identity, identity_len, &app_id)) goto done;
    if (!notice_win_hstring_literal(L"Windows.UI.Notifications.ToastNotificationManager",
                                    &manager_class)) {
        goto done;
    }
    if (!notice_win_hstring_literal(L"Windows.UI.Notifications.ToastNotification",
                                    &factory_class)) {
        goto done;
    }
    hr = RoGetActivationFactory(manager_class, &notice_iid_toast_manager_statics,
                                (void **)&manager);
    if (FAILED(hr) || !manager) goto done;
    hr = manager->lpVtbl->CreateToastNotifierWithId(manager, app_id, &notifier);
    if (FAILED(hr) || !notifier) goto done;
    hr = RoGetActivationFactory(factory_class, &notice_iid_toast_factory,
                                (void **)&factory);
    if (FAILED(hr) || !factory) goto done;
    ok = 1;
done:
    if (manager) (void)manager->lpVtbl->Release(manager);
    if (app_id) (void)WindowsDeleteString(app_id);
    if (manager_class) (void)WindowsDeleteString(manager_class);
    if (factory_class) (void)WindowsDeleteString(factory_class);
    free(identity);
    if (!ok) {
        if (notifier) (void)notifier->lpVtbl->Release(notifier);
        if (factory) (void)factory->lpVtbl->Release(factory);
        if (com_owned) RoUninitialize();
        return 0;
    }
    memset(g_win_tickets, 0, sizeof(g_win_tickets));
    g_win_notifier = notifier;
    g_win_factory = factory;
    g_win_com_owned = com_owned;
    return 1;
}

static void notice_backend_shutdown(void) {
    int i;
    for (i = 0; i < PC_NOTICE_SLOT_LIMIT; ++i) {
        if (g_win_tickets[i].serial) {
            NoticeWinTicket ticket = g_win_tickets[i];
            memset(&g_win_tickets[i], 0, sizeof(g_win_tickets[i]));
            notice_win_release_ticket(&ticket, 1, g_win_notifier);
        }
    }
    if (g_win_factory) {
        (void)g_win_factory->lpVtbl->Release(g_win_factory);
        g_win_factory = NULL;
    }
    if (g_win_notifier) {
        (void)g_win_notifier->lpVtbl->Release(g_win_notifier);
        g_win_notifier = NULL;
    }
    if (g_win_com_owned) {
        RoUninitialize();
        g_win_com_owned = 0;
    }
    /* The hidden message-only window is process-lifetime so a late PostMessage
       cannot target a recycled HWND; it is never visible and never polled. */
}
#endif /* !PC_NOTICE_WINDOWS_TEST */

#endif /* PC_NOTICE_WINDOWS_INC */
