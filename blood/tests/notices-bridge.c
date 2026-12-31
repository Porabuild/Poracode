// The queue between OS notification callbacks and the UI thread. No service is
// opened, so nothing reaches the desktop.
#include "../packages/shell_desktop/notification.c"

#include <stdio.h>

static unsigned wakes;
static int failures;

uint64_t blood_ui_post_event(uint64_t host, uint64_t kind, uint64_t mods, int64_t a, int64_t b) {
    if (host && kind == 0x5043 && !mods && !a && !b) ++wakes;
    return 1;
}

#define CHECK(value) do { if (!(value)) { ++failures; fprintf(stderr, "line %d: %s\n", __LINE__, #value); } } while (0)

int main(void) {
    CHECK(pc_notice_next(4) == 0);
    pc_notice_complete(4, 9, 1);
    pc_notice_complete(4, 10, 0);
    CHECK(wakes == 2);
    CHECK(pc_notice_next(4) == 19);
    CHECK(pc_notice_next(4) == 20);
    CHECK(pc_notice_next(4) == 0);

    // Another window's late answer is dropped and does not hide the next one.
    pc_notice_complete(3, 7, 1);
    pc_notice_complete(4, 8, 1);
    CHECK(pc_notice_next(4) == 17);
    CHECK(pc_notice_next(3) == 0);

    // Invalid tickets never queue or wake, and a full ring keeps the oldest.
    wakes = 0;
    pc_notice_complete(0, 1, 1);
    pc_notice_complete(4, 0, 1);
    pc_notice_complete(4, UINT64_MAX, 1);
    CHECK(wakes == 0);
    for (uint64_t id = 1; id <= ANSWER_CAP + 5; ++id) pc_notice_complete(4, id, 0);
    for (uint64_t id = 1; id <= ANSWER_CAP; ++id) CHECK(pc_notice_next(4) == id * 2);
    CHECK(pc_notice_next(4) == 0);

    CHECK(pc_notice_sound(NULL, 4) == 0);
    CHECK(pc_notice_sound((const uint8_t *)"x", 0) == 0);
    return failures ? 1 : 0;
}
