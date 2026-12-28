// What this process may not leave behind when it ends early: the lock that it
// holds and the folders that it works in. A failed print ends the process, as
// the panic of the reference does, but a panic still runs the cleanup.
#include "system.h"
#include <stdlib.h>
#include <string.h>

typedef struct { uint8_t *path, *record; size_t path_len, record_len; } Leftover;
static Leftover kept[8];
enum { MOST = sizeof kept / sizeof *kept };

static uint8_t *copy(const uint8_t *data, size_t len) {
    uint8_t *out = malloc(len + 1);
    if (out && len) memcpy(out, data, len);
    return out;
}

// A file with exactly this record, or a whole folder without one.
int64_t pc_cli_keep(const uint8_t *path, size_t len, const uint8_t *record, size_t record_len) {
    size_t at = 0;
    while (at < MOST && kept[at].path) ++at;
    if (at == MOST) return -1;
    Leftover item = {copy(path, len), copy(record, record_len), len, record_len};
    if (!item.path || !item.record) { free(item.path); free(item.record); return -1; }
    kept[at] = item;
    return 0;
}

void pc_cli_forget(const uint8_t *path, size_t len) {
    for (size_t at = MOST; at-- > 0;) {
        if (!kept[at].path || kept[at].path_len != len || memcmp(kept[at].path, path, len)) continue;
        free(kept[at].path);
        free(kept[at].record);
        kept[at] = (Leftover){0};
        return;
    }
}

static int unchanged(const Leftover *item) {
    int64_t file = pc_cli_open(item->path, item->path_len, OPEN_READ_OWN, 0);
    if (file < 0) return 0;
    uint8_t *found = malloc(item->record_len + 1);
    size_t size = 0;
    int64_t count = found ? 1 : 0;
    while (count > 0 && size <= item->record_len) {
        count = pc_cli_read(file, found + size, item->record_len + 1 - size);
        if (count > 0) size += (size_t)count;
    }
    int same = found && count == 0 && size == item->record_len && !memcmp(found, item->record, size);
    free(found);
    pc_cli_close(file);
    return same;
}

void pc_cli_abandon(uint32_t code) {
    for (size_t at = MOST; at-- > 0;) {
        Leftover *item = &kept[at];
        if (!item->path) continue;
        if (!item->record_len) pc_cli_remove_tree(item->path, item->path_len);
        else if (unchanged(item)) pc_cli_remove(item->path, item->path_len, 0);
    }
    pc_cli_exit(code);
}
