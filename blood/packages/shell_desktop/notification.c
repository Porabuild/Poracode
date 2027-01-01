// Desktop notifications for one primary window. The platform adapters show and
// retain them; this file queues their answers for the UI thread and plays the
// bundled notification sound. Notification text is never logged or stored.
#include "notification.h"

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern uint64_t blood_ui_post_event(uint64_t host, uint64_t kind, uint64_t mods, int64_t a, int64_t b);

#if defined(__APPLE__)
#ifdef PC_NOTICE_PANEL
#include "notice_panel_darwin.h"
static int panel_active;
#endif
#include "notices_darwin.h"
#elif defined(_WIN32)
#include "notices_windows.h"
#include <mmsystem.h>
#else
#include "notices_linux.h"
#endif

// Every ticket completes at most once and an adapter holds at most 64, so a
// ring twice that size cannot overflow while the UI thread drains each wake.
enum { ANSWER_CAP = 128, SOUND_PATH_MAX = 32768 };

static struct { uint64_t host, value; } answers[ANSWER_CAP];
static size_t answer_head, answer_count;

#if defined(_WIN32)
static SRWLOCK answer_lock = SRWLOCK_INIT;
static void answers_lock(void) { AcquireSRWLockExclusive(&answer_lock); }
static void answers_unlock(void) { ReleaseSRWLockExclusive(&answer_lock); }
#else
static pthread_mutex_t answer_lock = PTHREAD_MUTEX_INITIALIZER;
static void answers_lock(void) { pthread_mutex_lock(&answer_lock); }
static void answers_unlock(void) { pthread_mutex_unlock(&answer_lock); }
#endif

void pc_notice_complete(uint64_t host, uint64_t ident, uint32_t clicked) {
    if (!host || !ident || ident > UINT64_MAX / 2) return;
    answers_lock();
    if (answer_count < ANSWER_CAP) {
        size_t at = (answer_head + answer_count++) % ANSWER_CAP;
        answers[at].host = host;
        answers[at].value = ident * 2 + (clicked ? 1 : 0);
    }
    answers_unlock();
    (void)blood_ui_post_event(host, 0x5043, 0, 0, 0);
}

// The next answer for host as id*2+clicked, or 0. Answers for a window that
// has closed are discarded.
uint64_t pc_notice_next(uint64_t host) {
    uint64_t value = 0;
    answers_lock();
    while (answer_count && !value) {
        if (answers[answer_head].host == host) value = answers[answer_head].value;
        answer_head = (answer_head + 1) % ANSWER_CAP;
        --answer_count;
    }
    answers_unlock();
    return value;
}

uint32_t pc_notice_open(uint64_t host) {
#if defined(_WIN32)
    // Windows attributes a toast to an application identity. A packaged build
    // already has one; an installer registers this one for the plain program.
    UINT32 packaged = 0;
    PWSTR named = NULL;
    if (GetCurrentApplicationUserModelId(&packaged, NULL) != ERROR_INSUFFICIENT_BUFFER) {
        if (SUCCEEDED(GetCurrentProcessExplicitAppUserModelID(&named)) && named) CoTaskMemFree(named);
        else (void)SetCurrentProcessExplicitAppUserModelID(L"com.poracode.blood");
    }
#endif
    return pc_notice_setup(host);
}

#if defined(__APPLE__)
static id player;
void pc_notice_release(void) {
    if (player) {
        (void)((BOOL (*)(id, SEL))objc_msgSend)(player, sel_registerName("stop"));
        pcn_send0(player, "release");
        player = nil;
    }
}
uint32_t pc_notice_sound(const uint8_t *path, uint64_t length) {
    if (!path || !length || length > SOUND_PATH_MAX) return 0;
    id pool = pcn_autorelease_pool();
    if (!player) {
        id file = pcn_string_from_utf8(path, length);
        id made = pcn_msg0((id)objc_getClass("NSSound"), "alloc");
        if (file && made) {
            player = ((id (*)(id, SEL, id, BOOL))objc_msgSend)(
                made, sel_registerName("initWithContentsOfFile:byReference:"), file, YES);
        }
        if (file) CFRelease((CFStringRef)file);
        if (player) ((void (*)(id, SEL, float))objc_msgSend)(player, sel_registerName("setVolume:"), 0.4f);
    }
    uint32_t played = 0;
    if (player) {
        // A second notification restarts the sound, as the web client does.
        (void)((BOOL (*)(id, SEL))objc_msgSend)(player, sel_registerName("stop"));
        ((void (*)(id, SEL, double))objc_msgSend)(player, sel_registerName("setCurrentTime:"), 0.0);
        played = ((BOOL (*)(id, SEL))objc_msgSend)(player, sel_registerName("play")) ? 1u : 0u;
    }
    pcn_send0(pool, "drain");
    return played;
}
#elif defined(_WIN32)
static int ready;
void pc_notice_release(void) {
    if (ready) mciSendStringW(L"close pc_notice", NULL, 0, NULL);
    ready = 0;
}
uint32_t pc_notice_sound(const uint8_t *path, uint64_t length) {
    if (!path || !length || length > SOUND_PATH_MAX || memchr(path, '"', (size_t)length)) return 0;
    if (!ready) {
        const WCHAR head[] = L"open \"";
        const WCHAR tail[] = L"\" type mpegvideo alias pc_notice";
        const size_t lead = sizeof head / sizeof *head - 1, trail = sizeof tail / sizeof *tail;
        int units = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)path, (int)length, NULL, 0);
        if (units <= 0) return 0;
        WCHAR *text = calloc(lead + (size_t)units + trail, sizeof *text);
        if (!text) return 0;
        memcpy(text, head, lead * sizeof *text);
        (void)MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)path, (int)length, text + lead, units);
        memcpy(text + lead + units, tail, trail * sizeof *text);
        ready = mciSendStringW(text, NULL, 0, NULL) == 0;
        free(text);
        if (!ready) return 0;
        (void)mciSendStringW(L"setaudio pc_notice volume to 400", NULL, 0, NULL);
    }
    return mciSendStringW(L"play pc_notice from 0", NULL, 0, NULL) == 0 ? 1u : 0u;
}
#else
// GStreamer decodes the file when the desktop has it. It is optional, like the
// notification service itself, and is never a link-time dependency.
static void *player;
static int (*set_state)(void *, int);
static void (*unref_player)(void *);
void pc_notice_release(void) {
    if (player) {
        set_state(player, 1); // GST_STATE_NULL
        unref_player(player);
        player = NULL;
    }
}
uint32_t pc_notice_sound(const uint8_t *path, uint64_t length) {
    static int tried;
    if (!path || !length || length > SOUND_PATH_MAX || memchr(path, 0, (size_t)length)) return 0;
    if (!tried) {
        tried = 1;
        void *gst = dlopen("libgstreamer-1.0.so.0", RTLD_NOW | RTLD_LOCAL);
        void *object = dlopen("libgobject-2.0.so.0", RTLD_NOW | RTLD_LOCAL);
        if (!gst || !object) return 0;
        int (*init)(int *, char ***, void **) = (int (*)(int *, char ***, void **))dlsym(gst, "gst_init_check");
        void *(*make)(const char *, const char *) = (void *(*)(const char *, const char *))dlsym(gst, "gst_element_factory_make");
        char *(*uri_of)(const char *, void **) = (char *(*)(const char *, void **))dlsym(gst, "gst_filename_to_uri");
        void (*set)(void *, const char *, ...) = (void (*)(void *, const char *, ...))dlsym(object, "g_object_set");
        set_state = (int (*)(void *, int))dlsym(gst, "gst_element_set_state");
        unref_player = (void (*)(void *))dlsym(object, "g_object_unref");
        if (!unref_player || !init || !make || !uri_of || !set || !set_state || !init(NULL, NULL, NULL)) return 0;
        char *file = malloc((size_t)length + 1);
        if (!file) return 0;
        memcpy(file, path, (size_t)length);
        file[length] = 0;
        char *uri = uri_of(file, NULL);
        free(file);
        if (!uri) return 0;
        void *made = make("playbin", NULL);
        // The URI comes from g_malloc, whose allocator is the C library's.
        if (made) set(made, "uri", uri, "volume", 0.4, (void *)0);
        free(uri);
        player = made;
    }
    if (!player) return 0;
    enum { STATE_READY = 2, STATE_PLAYING = 4 };
    (void)set_state(player, STATE_READY);
    return set_state(player, STATE_PLAYING) != 0 ? 1u : 0u;
}
#endif
