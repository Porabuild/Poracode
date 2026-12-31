// Focused mocked-dispatch tests for notice_darwin.inc. No real notifications
// or Objective-C runtime calls are used: the PC_NOTICE_TEST seam replaces the
// OS backend with counting mocks and drives the callback entry points.
//
// Run through blood/tests/notices_test.py.

#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>

#include "../packages/shell_desktop/notification.h"

#define PC_NOTICE_TEST
#include "../packages/shell_desktop/notices_darwin.h"

typedef struct {
    int setup_calls;
    int settings_calls;
    int categories_calls;
    int submit_calls;
    int remove_calls;
    int shutdown_calls;
    int setup_ok;
    int settings_ok;
    int categories_ok;
    int submit_ok;
    uint64_t settings_generation;
    uint64_t categories_generation;
    uint64_t last_serial;
    uint32_t last_sound;
    uint64_t title_len;
    uint64_t body_len;
    uint8_t title[256];
    uint8_t body[512];
    uint64_t submit_serials[256];
    size_t submit_serial_count;
    char removed[4096][PCN_ID_BYTES];
    size_t removed_count;
} MockState;

typedef struct {
    uint64_t host;
    uint64_t ident;
    uint32_t clicked;
} Completion;

static MockState mock;
static Completion completions[256];
static size_t completion_count;
static int failures;

static void check_impl(int ok, int line, const char *expression) {
    if (ok) return;
    failures++;
    fprintf(stderr, "FAIL line %d: %s\n", line, expression);
}

#define CHECK(condition) check_impl((condition) ? 1 : 0, __LINE__, #condition)

void pc_notice_complete(uint64_t host, uint64_t ident, uint32_t clicked) {
    if (completion_count >= sizeof completions / sizeof completions[0]) return;
    completions[completion_count].host = host;
    completions[completion_count].ident = ident;
    completions[completion_count].clicked = clicked;
    completion_count++;
}

static void reset_mock(void) {
    memset(&mock, 0, sizeof mock);
    memset(completions, 0, sizeof completions);
    completion_count = 0;
    mock.setup_ok = 1;
    mock.settings_ok = 1;
    mock.categories_ok = 1;
    mock.submit_ok = 1;
}

static void fresh(void) {
    pc_notice_shutdown();
    reset_mock();
}

static int pcn_os_setup(void) {
    mock.setup_calls++;
    return mock.setup_ok;
}

static int pcn_os_request_settings(uint64_t generation) {
    mock.settings_calls++;
    mock.settings_generation = generation;
    return mock.settings_ok;
}

static int pcn_os_begin_categories(uint64_t generation) {
    mock.categories_calls++;
    mock.categories_generation = generation;
    return mock.categories_ok;
}

static int pcn_os_submit(uint64_t serial, const uint8_t *title, uint64_t title_len,
                         const uint8_t *body, uint64_t body_len, uint32_t sound) {
    mock.submit_calls++;
    mock.last_serial = serial;
    mock.last_sound = sound;
    mock.title_len = title_len;
    mock.body_len = body_len;
    if (title_len > 0 && title && title_len <= sizeof mock.title) {
        memcpy(mock.title, title, (size_t)title_len);
    }
    if (body_len > 0 && body && body_len <= sizeof mock.body) {
        memcpy(mock.body, body, (size_t)body_len);
    }
    if (mock.submit_serial_count < sizeof mock.submit_serials / sizeof mock.submit_serials[0]) {
        mock.submit_serials[mock.submit_serial_count++] = serial;
    }
    return mock.submit_ok;
}

static PcnHeld *asked[4];
static size_t ask_count;
static int ask_ok = 1;

static int pcn_os_ask(PcnHeld *held) {
    if (!ask_ok) return 0;
    asked[ask_count++] = held;
    return 1;
}

static void pcn_os_remove_many(const char *const *ids, size_t count) {
    mock.remove_calls++;
    for (size_t i = 0; i < count; ++i) {
        if (!ids[i]) continue;
        if (mock.removed_count >= sizeof mock.removed / sizeof mock.removed[0]) break;
        size_t length = strlen(ids[i]);
        if (length >= PCN_ID_BYTES) length = PCN_ID_BYTES - 1;
        memcpy(mock.removed[mock.removed_count], ids[i], length);
        mock.removed[mock.removed_count][length] = 0;
        mock.removed_count++;
    }
}

static void pcn_os_shutdown(void) {
    mock.shutdown_calls++;
}

static void test_utf8_decode(void) {
    uint16_t out[32];
    const uint8_t sample[] = {
        'A', 0x00, 0xC3, 0xA9, 0xE2, 0x82, 0xAC,
        0xF0, 0x9F, 0x98, 0x80, 0xFF, 0xC0, 0xAF,
        0xED, 0xA0, 0x80
    };
    size_t count = pcn_decode_utf8(sample, sizeof sample, out);
    CHECK(count == 12);
    CHECK(out[0] == 0x0041u);
    CHECK(out[1] == 0x0000u);
    CHECK(out[2] == 0x00E9u);
    CHECK(out[3] == 0x20ACu);
    CHECK(out[4] == 0xD83Du);
    CHECK(out[5] == 0xDE00u);
    for (size_t i = 6; i < 12; ++i) CHECK(out[i] == 0xFFFDu);

    const uint8_t truncated[] = { 0xE2, 0x82 };
    count = pcn_decode_utf8(truncated, sizeof truncated, out);
    CHECK(count == 2);
    CHECK(out[0] == 0xFFFDu && out[1] == 0xFFFDu);
}

static void test_setup_contract(void) {
    fresh();
    CHECK(pc_notice_setup(0) == 0);
    CHECK(mock.setup_calls == 0);
    mock.setup_ok = 0;
    CHECK(pc_notice_setup(5) == 0);
    CHECK(mock.setup_calls == 1);
    CHECK(mock.settings_calls == 0 && mock.categories_calls == 0);

    fresh();
    CHECK(pc_notice_setup(5) == 1);
    CHECK(mock.setup_calls == 1);
    CHECK(mock.settings_calls == 1 && mock.categories_calls == 1);
    uint64_t generation = mock.settings_generation;
    CHECK(generation != 0 && mock.categories_generation == generation);
    CHECK(pc_notice_setup(5) == 1);
    CHECK(mock.setup_calls == 1 && mock.settings_calls == 1 && mock.categories_calls == 1);
    CHECK(pc_notice_setup(6) == 0);
    CHECK(mock.setup_calls == 1);

    const uint8_t text[] = {'t'};
    CHECK(pc_notice_show(1, text, 1, text, 1, 0) == 0);
    pcn_settings_returned(generation + 100, 1, 2);
    pcn_categories_returned(generation + 100, 1);
    CHECK(pc_notice_show(1, text, 1, text, 1, 0) == 0);
    pcn_categories_returned(generation, 1);
    pcn_settings_returned(generation, 0, 0);
    CHECK(pc_notice_show(1, text, 1, text, 1, 0) == 0);
    pcn_settings_returned(generation, 1, 2);
    CHECK(pc_notice_show(1, text, 1, text, 1, 0) == 1);
    CHECK(completion_count == 0);
}

static void test_show_and_text(void) {
    fresh();
    CHECK(pc_notice_setup(41) == 1);
    uint64_t generation = mock.settings_generation;
    pcn_settings_returned(generation, 1, 2);
    pcn_categories_returned(generation, 1);

    const uint8_t title[] = {'R', 0x00, 'o', 0xFF, 0xE2, 0x82};
    const uint8_t body[] = {0xC3, 0xA9, 0x00, 'x'};
    CHECK(pc_notice_show(77, title, sizeof title, body, sizeof body, 1) == 1);
    CHECK(mock.submit_calls == 1);
    CHECK(mock.last_sound == 1);
    CHECK(mock.title_len == sizeof title && mock.body_len == sizeof body);
    CHECK(memcmp(mock.title, title, sizeof title) == 0);
    CHECK(memcmp(mock.body, body, sizeof body) == 0);
    CHECK(mock.last_serial != 0);
    uint64_t serial = mock.last_serial;
    char expected[PCN_ID_BYTES];
    pcn_make_id(serial, expected);
    CHECK(strncmp(expected, PCN_ID_PREFIX, strlen(PCN_ID_PREFIX)) == 0);

    CHECK(pc_notice_show(77, title, sizeof title, body, sizeof body, 1) == 0);
    CHECK(mock.submit_calls == 1);
    CHECK(pc_notice_show(0, title, 1, body, 1, 0) == 0);
    CHECK(pc_notice_show(78, NULL, 1, body, 1, 0) == 0);
    CHECK(pc_notice_show(78, title, PCN_MAX_TEXT_BYTES + 1, body, 1, 0) == 0);
    CHECK(pc_notice_show(78, NULL, 0, NULL, 0, 0) == 1);
    CHECK(mock.submit_calls == 2 && mock.last_sound == 0);
    CHECK(completion_count == 0);

    pcn_response_received(serial, 1);
    CHECK(completion_count == 1);
    CHECK(completions[0].host == 41 && completions[0].ident == 77 && completions[0].clicked == 1);
    pcn_response_received(serial, 0);
    pcn_response_received(999999, 1);
    CHECK(completion_count == 1);
}

static void test_failure_close_and_stale(void) {
    fresh();
    CHECK(pc_notice_setup(9) == 1);
    uint64_t generation = mock.settings_generation;
    pcn_settings_returned(generation, 1, 2);
    pcn_categories_returned(generation, 1);
    const uint8_t text[] = {'x'};

    CHECK(pc_notice_show(10, text, 1, text, 1, 0) == 1);
    uint64_t failed_serial = mock.last_serial;
    char failed_id[PCN_ID_BYTES];
    pcn_make_id(failed_serial, failed_id);
    pcn_add_completed(failed_serial, 1);
    CHECK(completion_count == 1);
    CHECK(completions[0].host == 9 && completions[0].ident == 10 && completions[0].clicked == 0);
    pcn_add_completed(failed_serial, 1);
    CHECK(completion_count == 1);
    CHECK(mock.removed_count >= 1);
    CHECK(strcmp(mock.removed[mock.removed_count - 1], failed_id) == 0);
    pcn_response_received(failed_serial, 1);
    CHECK(completion_count == 1);

    CHECK(pc_notice_show(11, text, 1, text, 1, 0) == 1);
    uint64_t closed_serial = mock.last_serial;
    char closed_id[PCN_ID_BYTES];
    pcn_make_id(closed_serial, closed_id);
    size_t removed_before = mock.removed_count;
    pc_notice_close(11);
    CHECK(mock.removed_count == removed_before + 1);
    CHECK(strcmp(mock.removed[removed_before], closed_id) == 0);
    pc_notice_close(11);
    pc_notice_close(12345);
    CHECK(mock.removed_count == removed_before + 1);
    CHECK(completion_count == 1);
    pcn_response_received(closed_serial, 1);
    CHECK(completion_count == 1);
    pcn_add_completed(closed_serial, 0);
    CHECK(completion_count == 1);
    CHECK(mock.removed_count == removed_before + 2);
    CHECK(strcmp(mock.removed[removed_before + 1], closed_id) == 0);

    mock.submit_ok = 0;
    CHECK(pc_notice_show(12, text, 1, text, 1, 0) == 0);
    CHECK(completion_count == 1);
    mock.submit_ok = 1;
    CHECK(pc_notice_show(12, text, 1, text, 1, 0) == 1);
    CHECK(mock.submit_calls == 4);
}

static void test_capacity_and_shutdown(void) {
    fresh();
    CHECK(pc_notice_setup(55) == 1);
    uint64_t generation = mock.settings_generation;
    pcn_settings_returned(generation, 1, 2);
    pcn_categories_returned(generation, 1);
    const uint8_t text[] = {'z'};

    uint64_t first_serial = 0;
    uint64_t last_serial = 0;
    for (uint64_t i = 0; i < PCN_TICKET_CAP; ++i) {
        CHECK(pc_notice_show(1000 + i, text, 1, text, 1, 0) == 1);
        if (i == 0) first_serial = mock.last_serial;
        last_serial = mock.last_serial;
    }
    CHECK(mock.submit_calls == PCN_TICKET_CAP);
    CHECK(pc_notice_show(2000, text, 1, text, 1, 0) == 0);
    CHECK(mock.submit_calls == PCN_TICKET_CAP);

    pc_notice_close(1000);
    CHECK(pc_notice_show(1000, text, 1, text, 1, 0) == 1);
    CHECK(mock.submit_calls == PCN_TICKET_CAP + 1);
    uint64_t reuse_serial = mock.last_serial;
    CHECK(reuse_serial != first_serial && reuse_serial > last_serial);
    pcn_response_received(first_serial, 1);
    CHECK(completion_count == 0);
    CHECK(pc_notice_show(1000, text, 1, text, 1, 0) == 0);

    size_t removed_before = mock.removed_count;
    pc_notice_shutdown();
    CHECK(completion_count == 0);
    CHECK(mock.removed_count == removed_before + PCN_TICKET_CAP);
    CHECK(mock.shutdown_calls == 1);
    size_t removed_after = mock.removed_count;
    pc_notice_shutdown();
    CHECK(mock.removed_count == removed_after);
    CHECK(mock.shutdown_calls == 1);

    pcn_response_received(reuse_serial, 1);
    pcn_add_completed(reuse_serial, 1);
    pcn_settings_returned(generation, 1, 2);
    pcn_categories_returned(generation, 1);
    CHECK(completion_count == 0);
    CHECK(pc_notice_show(3000, text, 1, text, 1, 0) == 0);

    uint64_t old_generation = generation;
    reset_mock();
    CHECK(pc_notice_setup(56) == 1);
    uint64_t new_generation = mock.settings_generation;
    CHECK(new_generation != old_generation);
    pcn_settings_returned(old_generation, 1, 2);
    pcn_categories_returned(old_generation, 1);
    CHECK(pc_notice_show(3001, text, 1, text, 1, 0) == 0);
    pcn_settings_returned(new_generation, 1, 2);
    pcn_categories_returned(new_generation, 1);
    CHECK(pc_notice_show(3001, text, 1, text, 1, 0) == 1);
    pc_notice_shutdown();
    CHECK(mock.shutdown_calls == 1);
}

static void test_setup_request_failure(void) {
    fresh();
    mock.settings_ok = 0;
    CHECK(pc_notice_setup(70) == 0);
    CHECK(mock.setup_calls == 1);
    CHECK(mock.shutdown_calls == 1);
    CHECK(pc_notice_show(1, (const uint8_t *)"a", 1, (const uint8_t *)"b", 1, 0) == 0);

    fresh();
    mock.categories_ok = 0;
    CHECK(pc_notice_setup(71) == 0);
    CHECK(mock.setup_calls == 1);
    CHECK(mock.shutdown_calls == 1);
    CHECK(completion_count == 0);
}

static void undecided(uint64_t host) {
    fresh();
    ask_count = 0;
    ask_ok = 1;
    CHECK(pc_notice_setup(host) == 1);
    pcn_categories_returned(mock.categories_generation, 1);
    pcn_settings_returned(mock.settings_generation, 1, PCN_AUTH_UNDECIDED);
}

static void test_permission_request(void) {
    const uint8_t title[] = {'t', 0x00, 'x'};
    const uint8_t body[] = {'b', 'y'};

    // Granted: the waiting text is delivered once, then nothing asks again.
    undecided(80);
    CHECK(pc_notice_show(1, title, sizeof title, body, sizeof body, 0) == 1);
    CHECK(ask_count == 1 && mock.submit_calls == 0);
    pcn_permission_returned(asked[0], 1);
    CHECK(mock.submit_calls == 1 && completion_count == 0);
    CHECK(mock.title_len == sizeof title && memcmp(mock.title, title, sizeof title) == 0);
    CHECK(mock.body_len == sizeof body && memcmp(mock.body, body, sizeof body) == 0);
    CHECK(pc_notice_show(2, title, 1, body, 1, 0) == 1);
    CHECK(ask_count == 1 && mock.submit_calls == 2);

    // Refused: every waiting ticket is dismissed and later ones are declined.
    undecided(81);
    CHECK(pc_notice_show(3, title, 1, body, 1, 0) == 1);
    CHECK(pc_notice_show(4, title, 1, body, 1, 0) == 1);
    pcn_permission_returned(asked[0], 0);
    pcn_permission_returned(asked[1], 0);
    CHECK(mock.submit_calls == 0 && completion_count == 2);
    CHECK(completions[0].ident == 3 && completions[0].clicked == 0);
    CHECK(completions[1].ident == 4 && completions[1].clicked == 0);
    CHECK(pc_notice_show(5, title, 1, body, 1, 0) == 0);
    CHECK(ask_count == 2);

    // Closed while the prompt is open: a late grant shows nothing.
    undecided(82);
    CHECK(pc_notice_show(6, title, 1, body, 1, 0) == 1);
    pc_notice_close(6);
    pcn_permission_returned(asked[0], 1);
    CHECK(mock.submit_calls == 0 && completion_count == 0);

    // Shut down while the prompt is open.
    undecided(83);
    CHECK(pc_notice_show(7, title, 1, body, 1, 0) == 1);
    pc_notice_shutdown();
    pcn_permission_returned(asked[0], 1);
    CHECK(mock.submit_calls == 0 && completion_count == 0);

    // A request that cannot start leaves no ticket behind.
    undecided(84);
    ask_ok = 0;
    CHECK(pc_notice_show(8, title, 1, body, 1, 0) == 0);
    ask_ok = 1;
    CHECK(pc_notice_show(8, title, 1, body, 1, 0) == 1);
    pcn_permission_returned(asked[0], 0);
}

int main(void) {
    test_utf8_decode();
    test_setup_contract();
    test_show_and_text();
    test_failure_close_and_stale();
    test_capacity_and_shutdown();
    test_setup_request_failure();
    test_permission_request();
    if (failures) {
        fprintf(stderr, "%d failure(s)\n", failures);
        return 1;
    }
    printf("notice_darwin mocked tests passed\n");
    return 0;
}
