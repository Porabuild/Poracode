// Linked only in the isolated mock manifest. No platform input, capture,
// application enumeration, code signing or guard libraries are linked here.
#include "fixture.h"
#include "../../capture/frame.h"
#include "../../elements/tree.h"
static char field[2048] = "initial";
static atomic_flag changing = ATOMIC_FLAG_INIT;
static atomic_uint front = 18;
static atomic_uint captures;
static atomic_uint walks, browser_reads;
static atomic_uint watch_reads;
static atomic_bool applied;

bool cu_observation_count_ok(void) { return !atomic_load(&applied) || atomic_load(&watch_reads) == 1; }

void cu_enumerate(CuList *rows, bool catalog, int64_t target, uint64_t token) {
    (void)target;
    if (pc_cu_cancelled(token)) return;
    if (catalog) {
        cu_append(rows, NULL, "/Applications/Fixture.app", "Fixture", "");
        return;
    }
    int width = mode("stream-4k") ? 3840 : mode("stream-hd") || mode("stream-cancel") ? 1920 : 320;
    for (int id = 17; id <= 18; id++) {
        CuWindow w = {.id = id,
                      .pid = 30,
                      .frame = {-40, 7, width, width * 9 / 16},
                      .flags = atomic_load(&front) == (unsigned)id ? CU_FOREGROUND : 0};
        cu_append(rows, &w, "/Applications/Fixture.app", "Fixture", id == 17 ? "Editor" : "Other");
    }
    cu_append(rows, NULL, "", "ignored", "Poracode Computer Use Overlay");
}

int32_t cu_launch(const char *name, bool foreground, uint64_t token) {
    (void)name;
    if (pc_cu_cancelled(token)) return -1;
    if (foreground) atomic_store(&front, 17);
    return 0;
}

int32_t cu_browser(const char *name) {
    (void)name;
    if (mode("page-arrives")) return atomic_fetch_add(&browser_reads, 1) == 0;
    if (mode("page-empty") || mode("page-shell")) return 1;
    if (mode("page-retry")) return atomic_fetch_add(&browser_reads, 1) == 0 ? -2 : 1;
    return mode("browser");
}
int32_t cu_web_access(uint32_t pid) { return pid == 30; }

int32_t cu_grab(CuFrame *f, const CuWindow *w, int32_t method, uint64_t token) {
    if (pc_cu_cancelled(token)) return CU_CAPTURE_FAILED;
    unsigned attempt = atomic_fetch_add(&captures, 1);
    if ((mode("no-baseline") && !attempt) || (mode("early-missing") && attempt == 1) ||
        (mode("both-missing") && attempt))
        return CU_CAPTURE_DENIED;
    if (mode("capture-failed")) {
        snprintf(f->error, sizeof(f->error), "fixture could not capture");
        return CU_CAPTURE_FAILED;
    }
    if (method == CU_SCK && mode("timeout")) return CU_CALLBACK_TIMEOUT;
    if (method == CU_SCK && mode("fallback")) {
        snprintf(f->error, sizeof(f->error), "fixture SCK error");
        return CU_CAPTURE_FAILED;
    }
    if (!cu_pixels(f, w->frame.width, w->frame.height)) return CU_CAPTURE_FAILED;
    if (mode("stream-hd") || mode("stream-4k") || mode("stream-cancel")) {
        // High-entropy synthetic BGRA keeps the lossless image over 4 MiB.
        uint32_t state = 1234567;
        for (size_t i = 0; i < (size_t)f->width * f->height; ++i) {
            state = state * 1664525u + 1013904223u;
            uint8_t *pixel = f->pixels + i * 4;
            pixel[0] = (uint8_t)(state >> 8);
            pixel[1] = (uint8_t)(state >> 16);
            pixel[2] = (uint8_t)(state >> 24);
            pixel[3] = 255;
        }
        if (mode("stream-cancel") && !attempt) {
            fputs("mock-frame-pending\n", stderr);
            fflush(stderr);
            for (int j = 0; j < 200 && !pc_cu_cancelled(token); ++j)
                tick();
            return CU_CAPTURE_FAILED;
        }
        return method == CU_CG ? CU_CG : CU_SCK;
    }
    memset(f->pixels, 0, (size_t)f->width * f->height * 4);
    if ((mode("early-missing") && attempt == 2) || (mode("early-change") && attempt == 1))
        f->pixels[4 * (40 * f->width + 30)] = 127;
    if (mode("distant-change") && attempt) f->pixels[0] = 127;
    return method == CU_CG ? CU_CG : CU_SCK;
}

int32_t pc_cu_send(const CuGesture *g, const uint8_t *title, size_t nt, const uint8_t *text, size_t n,
                   const uint32_t *keys, size_t count, const CuPoint *path, size_t steps, uint64_t token,
                   CuReport *out) {
    (void)title;
    (void)nt;
    (void)keys;
    (void)count;
    (void)path;
    if (g->window.pid != 30 || g->window.id < 17 || g->window.id > 18) return CU_GONE;
    if (g->kind == CU_DRAG && (!steps || steps > 200)) return CU_SEND_FAILED;
    if (g->foreground) atomic_store(&front, (unsigned)g->window.id);
    out->target = g->window.id;
    if (mode("stalled") && g->kind == CU_TEXT && n == 5 && !memcmp(text, "stall", 5)) {
        // Simulated non-cancellable OS operation. Only this test image can
        // outlive the five-second input deadline on purpose.
        for (int j = 0; j < 580; ++j)
            tick();
        return CU_SENT;
    }
    if (g->kind == CU_TEXT && n == 4 && !memcmp(text, "wait", 4)) {
        for (int j = 0; j < 200; j++) {
            if (pc_cu_cancelled(token)) return CU_GONE;
            tick();
        }
    }
    return CU_SENT;
}

bool cu_root(CuTree *tree, bool hit, CuPoint pt, uint64_t token) {
    (void)pt;
    if (pc_cu_cancelled(token) || hit) return false;
    atomic_fetch_add(&walks, 1);
    return cu_add(tree, 0, (void *)(uintptr_t)1);
}

bool cu_same(void *a, void *b) { return a == b; }
void cu_release_context(void *object) { (void)object; }
void cu_release_object(void *object) { (void)object; }

bool cu_describe(CuTree *tree, uint32_t index, CuAttributes *a, bool live, uint64_t token) {
    if (pc_cu_cancelled(token)) return false;
    if (index == 0) {
        cu_field(a, 0, "AXWindow");
        if (mode("page-empty") || mode("page-arrives") || mode("page-shell")) {
            char text[32];
            snprintf(text, sizeof(text), "walk-%u", atomic_load(&walks));
            cu_field(a, 1, text);
        } else
            cu_field(a, 1, tree->title);
        a->info.bounds = (CuRect){0, 0, 320, 180};
        if (!live) {
            cu_add(tree, 0, (void *)(uintptr_t)2);
            cu_add(tree, 0, (void *)(uintptr_t)3);
        }
    } else if (index == 1) {
        cu_field(a, 0, "AXButton");
        bool changed = false;
        if (live && atomic_load(&applied)) {
            unsigned poll = atomic_fetch_add(&watch_reads, 1);
            changed = poll > 0 || mode("cancel-observed");
        }
        cu_field(a, 1, changed ? "Sent" : "Send");
        a->info.actions = CU_INVOKE | CU_CLICK;
        a->info.bounds = (CuRect){10, 10, 70, 30};
        if (!live) cu_add(tree, 1, (void *)(uintptr_t)1); // cycle
    } else if (index == 3) {
        cu_field(a, 0, "AXStaticText");
        cu_field(a, 1, "Loaded page");
        a->info.bounds = (CuRect){10, 60, 75, 20};
    } else {
        bool loaded = atomic_load(&walks) >= 3;
        bool page =
            mode("browser") || mode("page-empty") || mode("page-arrives") || (mode("page-shell") && loaded);
        if (!live && (mode("page-arrives") || mode("page-shell")) && loaded)
            cu_add(tree, index, (void *)(uintptr_t)4);
        cu_field(a, 0, page ? "AXWebArea" : "AXTextField");
        cu_field(a, 1, "Search");
        cu_field(a, 3, "query");
        while (atomic_flag_test_and_set(&changing)) {
        }
        cu_field(a, 2, field);
        atomic_flag_clear(&changing);
        a->info.flags = CU_KNOWN_VALUE;
        a->info.actions = CU_SET_VALUE;
        a->info.bounds = (CuRect){10, 60, 120, 30};
    }
    return true;
}

int32_t cu_apply(const CuTree *tree, uint32_t index, uint32_t action, const uint8_t *value, size_t len,
                 uint64_t token) {
    if (pc_cu_cancelled(token) || tree->window.pid != 30) return -1;
    if (mode("number-only")) return CU_NON_NUMERIC;
    if (mode("atspi-error")) return cu_diagnostic(token, CU_ATSPI_ERROR, "AT-SPI set text: offline");
    if (mode("uia-error")) return cu_diagnostic(token, CU_UIA_ACTION, "Unavailable (0x80004005)");
    if (mode("uia-read-only")) return cu_diagnostic(token, CU_UIA_WRITE, "Read only (0x80070005)");
    if (mode("uia-pattern")) return cu_diagnostic(token, CU_UIA_PATTERN, "Missing (0x80004002)");
    if (index == 1 && action == CU_INVOKE && (mode("cancel-watch") || mode("cancel-observed"))) {
        fputs("mock-action-pending\n", stderr);
        fflush(stderr);
        for (int j = 0; j < 200 && !pc_cu_cancelled(token); ++j)
            tick();
        if (!pc_cu_cancelled(token)) return 0;
        atomic_store(&applied, true);
        return 1;
    }
    if (index == 2 && action == CU_SET_VALUE && len < sizeof(field)) {
        while (atomic_flag_test_and_set(&changing)) {
        }
        if (len) memcpy(field, value, len);
        field[len] = 0;
        atomic_flag_clear(&changing);
        return 1;
    }
    return index == 1 && (action == CU_INVOKE || action == 512);
}

#ifdef __linux__
void cu_portal_close(void) {}
#endif

#ifdef _WIN32
int32_t pc_cu_win_probe(const CuWindow *w) { return w->pid == 30 ? 0 : -1; }
#endif
