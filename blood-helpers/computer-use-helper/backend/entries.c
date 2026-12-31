#include "desktop.h"
#include <limits.h>
#include <stdlib.h>
#include <string.h>

static void free_rows(CuList *list) {
    for (size_t i = 0; i < list->count; i++) {
        free(list->rows[i].app);
        free(list->rows[i].name);
        free(list->rows[i].title);
    }
    free(list->rows);
}

static char *copy_text(const char *text) {
    if (!text) text = "";
    size_t len = strlen(text);
    if (len > 1024 * 1024) return NULL;
    char *copy = malloc(len + 1);
    if (copy) memcpy(copy, text, len + 1);
    return copy;
}

void cu_append(CuList *list, const CuWindow *info, const char *app, const char *name, const char *title) {
    if (list->failed || list->count == 16384) {
        list->failed = true;
        return;
    }
    if (list->count == list->capacity) {
        size_t next = list->capacity ? 2 * list->capacity : 32;
        CuEntry *rows = realloc(list->rows, next * sizeof(*rows));
        if (!rows) {
            list->failed = true;
            return;
        }
        list->rows = rows;
        list->capacity = next;
    }
    CuEntry *entry = &list->rows[list->count++];
    entry->info = info ? *info : (CuWindow){0};
    entry->app = copy_text(app);
    entry->name = copy_text(name);
    entry->title = copy_text(title);
    if (!entry->app || !entry->name || !entry->title) list->failed = true;
}

uint64_t pc_cu_windows(int32_t catalog, int64_t target, uint64_t token) {
    CuList *list = calloc(1, sizeof(*list));
    if (!list) return 0;
    cu_enumerate(list, catalog != 0, target, token);
    if (list->failed) {
        free_rows(list);
        free(list);
        return 0;
    }
    return (uintptr_t)list;
}

void pc_cu_windows_free(uint64_t handle) {
    CuList *list = (CuList *)(uintptr_t)handle;
    if (list) {
        free_rows(list);
        free(list);
    }
}

int32_t pc_cu_window(uint64_t handle, uint64_t index, CuWindow *out) {
    const CuList *list = (const CuList *)(uintptr_t)handle;
    if (!list || index >= list->count) return 0;
    *out = list->rows[index].info;
    return 1;
}

uint64_t pc_cu_window_text(uint64_t handle, uint64_t index, int32_t field, uint8_t *out, size_t capacity) {
    const CuList *list = (const CuList *)(uintptr_t)handle;
    if (!list || index >= list->count) return 0;
    const CuEntry *entry = &list->rows[index];
    const char *s = field == 0 ? entry->app : field == 1 ? entry->name : entry->title;
    size_t length = strlen(s);
    if (length && length <= capacity) memcpy(out, s, length);
    return length;
}

int32_t pc_cu_launch(const uint8_t *app, size_t length, int32_t foreground, uint64_t token) {
    if (!length || length > INT_MAX || memchr(app, 0, length)) return -1;
    char *name = malloc(length + 1);
    if (!name) return cu_diagnostic(token, -1, "out of memory");
    memcpy(name, app, length);
    name[length] = 0;
    int32_t status = cu_launch(name, foreground != 0, token);
    free(name);
    return status;
}

#ifndef _WIN32
int32_t pc_cu_win_probe(const CuWindow *w) {
    (void)w;
    return 0;
}
#endif
