/*
 * Focused mocked lifecycle tests for notice_windows.inc.
 *
 * No real toast, no WinRT, no Windows-only headers: compile with a C11
 * compiler and run on any host:
 *   clang -std=c11 -Wall -Wextra -Werror notice_windows_tests.c -o notice_windows_tests
 *   ./notice_windows_tests
 * These tests are not executed by the adapter author; the shared task gate
 * owns compilation and test runs.
 */
#define PC_NOTICE_WINDOWS_TEST
#include "../packages/shell_desktop/notices_windows.h"

#include <assert.h>
#include <stdio.h>

typedef struct Completion {
    uint64_t host;
    uint64_t ident;
    uint32_t clicked;
} Completion;

typedef struct ClearCall {
    uint64_t serial;
    int hide;
} ClearCall;

static Completion g_completions[512];
static size_t g_completion_count;
static ClearCall g_clears[1024];
static size_t g_clear_count;
static int g_setup_calls;
static int g_shutdown_calls;
static int g_show_calls;
static int g_wake_calls;
static int g_show_result = 1;
static int g_inject_event;
static uint64_t g_last_setup_host;
static uint64_t g_last_show_serial;
static uint16_t *g_last_xml;
static size_t g_last_xml_len;

void pc_notice_complete(uint64_t host, uint64_t ident, uint32_t clicked) {
    assert(g_completion_count < sizeof(g_completions) / sizeof(g_completions[0]));
    g_completions[g_completion_count].host = host;
    g_completions[g_completion_count].ident = ident;
    g_completions[g_completion_count].clicked = clicked;
    g_completion_count++;
}

static int notice_backend_setup(uint64_t host) {
    g_setup_calls++;
    g_last_setup_host = host;
    return 1;
}

static void notice_backend_shutdown(void) {
    g_shutdown_calls++;
}

static int notice_backend_show(uint64_t serial, const uint16_t *xml, size_t xml_len) {
    g_show_calls++;
    g_last_show_serial = serial;
    free(g_last_xml);
    g_last_xml = NULL;
    g_last_xml_len = 0;
    if (xml && xml_len) {
        g_last_xml = (uint16_t *)malloc(xml_len * sizeof(uint16_t));
        if (!g_last_xml) return 0;
        memcpy(g_last_xml, xml, xml_len * sizeof(uint16_t));
        g_last_xml_len = xml_len;
    }
    if (g_inject_event) {
        uint32_t clicked = (g_inject_event == 1) ? 1u : 0u;
        notice_os_event(serial, clicked);
    }
    return g_show_result;
}

static void notice_backend_clear(uint64_t serial, int hide) {
    assert(g_clear_count < sizeof(g_clears) / sizeof(g_clears[0]));
    g_clears[g_clear_count].serial = serial;
    g_clears[g_clear_count].hide = hide;
    g_clear_count++;
}

static void notice_backend_wake(void) {
    g_wake_calls++;
}

static void reset_observations(void) {
    free(g_last_xml);
    g_last_xml = NULL;
    g_last_xml_len = 0;
    g_completion_count = 0;
    g_clear_count = 0;
    g_show_calls = 0;
    g_wake_calls = 0;
    g_show_result = 1;
    g_inject_event = 0;
}

static int xml_has_ascii(const uint16_t *xml, size_t len, const char *ascii) {
    size_t n = strlen(ascii);
    size_t i;
    size_t j;
    if (!xml || n > len) return 0;
    for (i = 0; i + n <= len; ++i) {
        for (j = 0; j < n; ++j) {
            if (xml[i + j] != (uint16_t)(unsigned char)ascii[j]) break;
        }
        if (j == n) return 1;
    }
    return 0;
}

static int xml_has_units(const uint16_t *xml, size_t len,
                         const uint16_t *units, size_t n) {
    size_t i;
    if (!xml || !units || n > len) return 0;
    for (i = 0; i + n <= len; ++i) {
        if (memcmp(xml + i, units, n * sizeof(uint16_t)) == 0) return 1;
    }
    return 0;
}

static const uint8_t kTitle[] = { 'P', 'r', 'o', 'j', 'e', 'c', 't' };
static const uint8_t kBody[] = { 'B', 'o', 'd', 'y' };

static void test_setup_validation_and_sanitization(void) {
    int setup_before;
    static const uint8_t weird_title[] = {
        'A', 0x00, 'B', ' ', '&', ' ', '<', 't', 'a', 'g', '>', '"', 0xFF
    };
    static const uint8_t weird_body[] = {
        0xF0, 0x9F, 0x98, 0x80, 0x01, 0xE2, 0x82,
        0xC0, 0xAF, 0xED, 0xA0, 0x80
    };
    static const uint16_t escaped_title[] = {
        'A', 0xFFFD, 'B', ' ', '&', 'a', 'm', 'p', ';', ' ', '&', 'l', 't', ';',
        't', 'a', 'g', '&', 'g', 't', ';', '"'
    };
    static const uint16_t emoji[] = { 0xD83D, 0xDE00 };
    uint8_t dummy = 0;

    reset_observations();
    pc_notice_shutdown();
    reset_observations();
    assert(pc_notice_show(1, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 0);
    assert(pc_notice_setup(11) == 1);
    assert(g_last_setup_host == 11);
    setup_before = g_setup_calls;
    assert(pc_notice_setup(12) == 0);
    assert(pc_notice_setup(11) == 1);
    assert(g_setup_calls == setup_before);

    assert(pc_notice_show(0, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 0);
    assert(pc_notice_show(2, NULL, 1, kBody, sizeof(kBody), 0) == 0);
    assert(pc_notice_show(3, kTitle, sizeof(kTitle), NULL, 1, 0) == 0);
    assert(pc_notice_show(4, &dummy, PC_NOTICE_TITLE_MAX_BYTES + 1, NULL, 0, 0) == 0);
    assert(pc_notice_show(5, kTitle, sizeof(kTitle), &dummy,
                          PC_NOTICE_BODY_MAX_BYTES + 1, 0) == 0);
    assert(g_show_calls == 0);

    assert(pc_notice_show(42, weird_title, sizeof(weird_title),
                          weird_body, sizeof(weird_body), 0) == 1);
    assert(g_last_xml && g_last_xml_len > 0);
    assert(xml_has_ascii(g_last_xml, g_last_xml_len, "<toast activationType=\"foreground\""));
    assert(xml_has_ascii(g_last_xml, g_last_xml_len, "<audio silent=\"true\"/>"));
    assert(xml_has_ascii(g_last_xml, g_last_xml_len, "&amp; &lt;tag&gt;"));
    assert(!xml_has_ascii(g_last_xml, g_last_xml_len, "<tag>"));
    assert(xml_has_units(g_last_xml, g_last_xml_len, escaped_title,
                         sizeof(escaped_title) / sizeof(escaped_title[0])));
    assert(xml_has_units(g_last_xml, g_last_xml_len, emoji, 2));
    assert(!xml_has_ascii(g_last_xml, g_last_xml_len, "launch"));
    assert(!xml_has_ascii(g_last_xml, g_last_xml_len, "arguments"));
    assert(!xml_has_ascii(g_last_xml, g_last_xml_len, "<script"));
    pc_notice_close(42);
    reset_observations();

    assert(pc_notice_show(43, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 1) == 1);
    assert(!xml_has_ascii(g_last_xml, g_last_xml_len, "silent"));
    assert(!xml_has_ascii(g_last_xml, g_last_xml_len, "<audio"));
    pc_notice_close(43);
    reset_observations();

    assert(pc_notice_show(44, NULL, 0, NULL, 0, 0) == 1);
    assert(xml_has_ascii(g_last_xml, g_last_xml_len, "<text></text>"));
    pc_notice_close(44);
    reset_observations();

    assert(pc_notice_show(45, kTitle, sizeof(kTitle), NULL, 0, 0) == 1);
    pc_notice_close(45);
    pc_notice_shutdown();
    reset_observations();
}

static void test_completion_once_and_reap(void) {
    uint64_t serial;
    uint64_t serial2;
    uint64_t serial3;

    reset_observations();
    assert(pc_notice_setup(100) == 1);

    assert(pc_notice_show(1, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    serial = g_last_show_serial;
    assert(serial != 0);
    notice_os_event(serial, 1);
    assert(g_completion_count == 1);
    assert(g_completions[0].host == 100);
    assert(g_completions[0].ident == 1);
    assert(g_completions[0].clicked == 1);
    assert(g_wake_calls == 1);
    notice_os_event(serial, 1);
    notice_os_event(serial, 0);
    assert(g_completion_count == 1);
    assert(g_clear_count == 0);
    notice_reap_on_ui();
    assert(g_clear_count == 1);
    assert(g_clears[0].serial == serial && g_clears[0].hide == 0);
    notice_os_event(serial, 1);
    assert(g_completion_count == 1 && g_clear_count == 1);

    reset_observations();
    assert(pc_notice_show(2, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    serial2 = g_last_show_serial;
    notice_os_event(serial2, 0);
    assert(g_completion_count == 1 && g_completions[0].clicked == 0);
    notice_os_event(serial2, 0);
    assert(g_completion_count == 1);
    notice_reap_on_ui();
    assert(g_clear_count == 1 && g_clears[0].hide == 0);

    reset_observations();
    assert(pc_notice_show(3, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    serial3 = g_last_show_serial;
    notice_os_event(serial3, 0);
    assert(g_completion_count == 1 && g_completions[0].ident == 3 &&
           g_completions[0].clicked == 0);
    notice_reap_on_ui();
    assert(g_clear_count == 1 && g_clears[0].serial == serial3 && g_clears[0].hide == 0);

    pc_notice_shutdown();
    reset_observations();
}

static void test_close_cancels_and_reuse_is_stale_safe(void) {
    uint64_t first;
    uint64_t second;

    reset_observations();
    assert(pc_notice_setup(200) == 1);
    assert(pc_notice_show(4, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    first = g_last_show_serial;
    pc_notice_close(4);
    assert(g_completion_count == 0);
    assert(g_clear_count == 1 && g_clears[0].serial == first && g_clears[0].hide == 1);
    pc_notice_close(4);
    assert(g_clear_count == 1);
    notice_os_event(first, 1);
    assert(g_completion_count == 0);

    reset_observations();
    assert(pc_notice_show(4, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    second = g_last_show_serial;
    assert(second != first);
    notice_os_event(first, 0);
    assert(g_completion_count == 0);
    notice_os_event(second, 1);
    assert(g_completion_count == 1);
    assert(g_completions[0].host == 200 && g_completions[0].ident == 4 &&
           g_completions[0].clicked == 1);
    notice_reap_on_ui();
    assert(g_clear_count == 1 && g_clears[0].serial == second && g_clears[0].hide == 0);
    pc_notice_close(999);
    assert(g_clear_count == 1);

    pc_notice_shutdown();
    reset_observations();
}

static void test_early_event_during_show(void) {
    uint64_t serial;
    uint64_t serial_ok;

    reset_observations();
    assert(pc_notice_setup(300) == 1);
    g_inject_event = 1;
    g_show_result = 1;
    assert(pc_notice_show(6, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    serial = g_last_show_serial;
    assert(g_completion_count == 1);
    assert(g_completions[0].host == 300 && g_completions[0].ident == 6 &&
           g_completions[0].clicked == 1);
    assert(g_wake_calls == 1);
    notice_os_event(serial, 0);
    assert(g_completion_count == 1);
    notice_reap_on_ui();
    assert(g_clear_count == 1 && g_clears[0].serial == serial && g_clears[0].hide == 0);

    reset_observations();
    g_show_result = 0;
    g_inject_event = 3;
    assert(pc_notice_show(7, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 0);
    assert(g_completion_count == 0);
    assert(g_clear_count == 0);
    assert(g_show_calls == 1);

    reset_observations();
    assert(pc_notice_show(7, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    serial_ok = g_last_show_serial;
    assert(serial_ok != 0);
    notice_os_event(serial_ok, 1);
    assert(g_completion_count == 1 && g_completions[0].ident == 7);
    notice_reap_on_ui();
    assert(g_clear_count == 1 && g_clears[0].hide == 0);

    pc_notice_shutdown();
    reset_observations();
}

static void test_duplicate_id_and_bounded_slots(void) {
    uint64_t serials[64];
    uint64_t serial;
    int i;
    int shutdown_before;
    int setup_before;

    reset_observations();
    assert(pc_notice_setup(400) == 1);
    assert(pc_notice_show(5, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    serial = g_last_show_serial;
    assert(pc_notice_show(5, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 0);
    assert(g_show_calls == 1);
    pc_notice_close(5);
    assert(g_clear_count == 1 && g_clears[0].serial == serial &&
           g_clears[0].hide == 1);

    reset_observations();
    for (i = 0; i < 64; ++i) {
        assert(pc_notice_show((uint64_t)(1000 + i), kTitle, sizeof(kTitle),
                              kBody, sizeof(kBody), 0) == 1);
        serials[i] = g_last_show_serial;
        assert(serials[i] != 0);
    }
    assert(g_show_calls == 64);
    assert(pc_notice_show(2000, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 0);
    assert(g_show_calls == 64);

    notice_os_event(serials[10], 1);
    assert(g_completion_count == 1 && g_completions[0].ident == 1010);
    assert(g_clear_count == 0);

    assert(pc_notice_show(3000, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    assert(g_clear_count == 1 && g_clears[0].serial == serials[10] &&
           g_clears[0].hide == 0);
    assert(g_show_calls == 65);

    reset_observations();
    shutdown_before = g_shutdown_calls;
    pc_notice_shutdown();
    assert(g_shutdown_calls == shutdown_before + 1);
    assert(g_completion_count == 0);
    assert(g_clear_count == 64);
    for (i = 0; i < 64; ++i) assert(g_clears[i].hide == 1);
    pc_notice_shutdown();
    assert(g_shutdown_calls == shutdown_before + 1);
    notice_os_event(serials[0], 1);
    assert(g_completion_count == 0);

    reset_observations();
    setup_before = g_setup_calls;
    assert(pc_notice_setup(500) == 1);
    assert(g_setup_calls == setup_before + 1);
    notice_os_event(serials[1], 1);
    assert(g_completion_count == 0);
    assert(pc_notice_show(5, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    serial = g_last_show_serial;
    assert(serial > serials[63]);
    notice_os_event(serial, 0);
    assert(g_completion_count == 1);
    assert(g_completions[0].host == 500 && g_completions[0].ident == 5 &&
           g_completions[0].clicked == 0);
    notice_reap_on_ui();
    assert(g_clear_count == 1 && g_clears[0].hide == 0);

    pc_notice_shutdown();
    reset_observations();
}

static void test_shutdown_cancels_active_and_is_one_client(void) {
    uint64_t active;
    uint64_t completed;
    int shutdown_before;
    int setup_before;

    reset_observations();
    assert(pc_notice_setup(600) == 1);
    assert(pc_notice_setup(601) == 0);
    assert(pc_notice_setup(600) == 1);
    assert(pc_notice_show(8, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    active = g_last_show_serial;
    assert(pc_notice_show(9, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    completed = g_last_show_serial;
    notice_os_event(completed, 1);
    assert(g_completion_count == 1 && g_completions[0].ident == 9);
    assert(g_clear_count == 0);

    reset_observations();
    shutdown_before = g_shutdown_calls;
    pc_notice_shutdown();
    assert(g_shutdown_calls == shutdown_before + 1);
    assert(g_completion_count == 0);
    assert(g_clear_count == 2);
    assert(g_clears[0].serial == active && g_clears[0].hide == 1);
    assert(g_clears[1].serial == completed && g_clears[1].hide == 0);
    notice_os_event(active, 1);
    notice_os_event(completed, 1);
    assert(g_completion_count == 0);
    pc_notice_shutdown();
    assert(g_shutdown_calls == shutdown_before + 1);

    reset_observations();
    setup_before = g_setup_calls;
    assert(pc_notice_setup(601) == 1);
    assert(g_setup_calls == setup_before + 1);
    notice_os_event(active, 1);
    notice_os_event(completed, 1);
    assert(g_completion_count == 0);
    assert(pc_notice_show(8, kTitle, sizeof(kTitle), kBody, sizeof(kBody), 0) == 1);
    notice_os_event(g_last_show_serial, 1);
    assert(g_completion_count == 1);
    assert(g_completions[0].host == 601 && g_completions[0].ident == 8 &&
           g_completions[0].clicked == 1);
    notice_reap_on_ui();
    pc_notice_shutdown();
    reset_observations();
}

int main(void) {
    test_setup_validation_and_sanitization();
    test_completion_once_and_reap();
    test_close_cancels_and_reuse_is_stale_safe();
    test_early_event_during_show();
    test_duplicate_id_and_bounded_slots();
    test_shutdown_cancels_active_and_is_one_client();
    printf("notice_windows mocked lifecycle tests passed\n");
    return 0;
}
