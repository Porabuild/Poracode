#ifdef STATIC_LINK
#include "strumdown-static.h"
#else
#include "strumdown.h"
#endif
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void verify_fence_transition(void) {
    const uint8_t bytes[] = "a\n\n~~~js\nx **bc";
    strumdown_Cursor c = {0};
    strumdown_Node nodes[16];
    uint8_t pool[64];
    for (size_t i = sizeof bytes - 2; i < sizeof bytes; i++) {
        uint64_t need = strumdown_append(bytes, i, 0, &c, 1, nodes, 16, pool, sizeof pool);
        assert((need >> 32) == 4 && nodes[2].kind == 6);
        assert(nodes[2].length == i - 9);
        assert(memcmp(pool + nodes[2].text, bytes + 9, nodes[2].length) == 0);
        assert(strumdown_rt_last_trap_code() == 0);
    }
}

static void verify_fence_growth(void) {
    uint8_t src[262] = "~~~js\n";
    memset(src + 6, 'x', 256);
    strumdown_Cursor c = {0};
    strumdown_Node node = {0};
    uint8_t pool[258] = {0};
    assert(strumdown_append(src, 6, 0, &c, 1, &node, 1, pool, sizeof pool));
    const uint64_t before = strumdown_allocs();
    for (size_t i = 7; i <= sizeof src; i++) {
        const uint64_t want = (UINT64_C(2) << 32) + i - 4;
        const strumdown_Cursor last = c;
        assert(strumdown_append(src, i, 0, &c, 1, &node, 1, pool, i - 5) == want);
        assert(!memcmp(&c, &last, sizeof c) && node.length == i - 7);
        assert(!memcmp(pool + node.length, "js", 2));
        assert(strumdown_append(src, i, 0, &c, 1, &node, 1, pool, sizeof pool) == want);
        assert(node.kind == 6 && node.length == i - 6 && pool[node.length - 1] == 'x');
    }
    assert(strumdown_rt_last_trap_code() == 0 && strumdown_allocs() == before);
    assert(fwrite(&node, sizeof node, 1, stdout) == 1);
    assert(fwrite(pool, 1, sizeof pool, stdout) == sizeof pool);
}

int main(void) {
    (void)strumdown_rt_thread_enter();
    assert(strumdown_abi_version() == 1);
    verify_fence_transition();
    assert(strumdown_node_bytes() == sizeof(strumdown_Node));
    assert(strumdown_stream_bytes() == sizeof(strumdown_Cursor));
    const uint8_t src[] =
        "# Résumé 🌱\n\n- [x] **ok** with $x^2$\n\n"
        "| a | b |\n| :- | -: |\n| ~~no~~ | [link](https://example.org) |\n\n"
        "~~~js\nalert('$x$')\n~~~\n";
    const uint8_t bad[] = {0xf0, 0x80, 0x80, 0x80};
    const size_t n = sizeof(src) - 1;
    const uint64_t need = strumdown_parse(src, n, 0, NULL, 0, NULL, 0);
    const size_t count = (need >> 32) - 1, bytes = (uint32_t)need;
    assert(need && count > 15 && count < 128 && bytes > 32 && bytes < 512);
    strumdown_Node nodes[128], stream[128];
    uint8_t text[512], pool[512];
    memset(nodes, 0x77, sizeof nodes);
    memset(text, 0x77, sizeof text);
    assert(!strumdown_parse(bad, 4, 0, nodes, 128, text, 512));
    assert(strumdown_rt_last_trap_code() == 0);
    assert(!strumdown_parse(src, n, 3, nodes, 128, text, 512));
    assert(strumdown_rt_last_trap_code() == 0);
    assert(strumdown_parse(src, n, 0, nodes, count-1, text, bytes) == need);
    assert(strumdown_parse(src, n, 0, nodes, count, text, bytes-1) == need);
    for (size_t i = 0; i < sizeof nodes; i++) assert(((uint8_t *)nodes)[i] == 0x77);
    for (size_t i = 0; i < sizeof text; i++) assert(text[i] == 0x77);
    assert(strumdown_parse(src, n, 0, nodes, count, text, bytes) == need);
    assert(text[bytes] == 0x77 && nodes[count].kind == 0x77777777);
    assert(nodes[0].kind == 2 && nodes[0].value == 1);
    strumdown_Cursor cursor = {0};
    assert(!strumdown_append(bad, 4, 1, &cursor, 1, stream, 128, pool, 512));
    assert(strumdown_rt_last_trap_code() == 0);
    assert(cursor.received == 0);
    assert(strumdown_append(src, n, 1, &cursor, 1, stream, count-1, pool, 512) == need);
    assert(cursor.received == 0);
    for (size_t i = 1; i <= n; i++) {
        assert(strumdown_append(src, i, 0, &cursor, 1, stream, 128, pool, 512));
        assert(cursor.received == i && cursor.valid <= i);
    }
    assert(strumdown_append(src, n, 1, &cursor, 1, stream, 128, pool, 512) == need);
    assert(memcmp(nodes, stream, count * sizeof(*nodes)) == 0);
    assert(memcmp(text, pool, bytes) == 0);
    assert(!strumdown_append(src, n, 0, &cursor, 1, stream, 128, pool, 512));
    assert(strumdown_rt_last_trap_code() == 0);
    assert(fwrite(nodes, sizeof(*nodes), count, stdout) == count);
    assert(fwrite(text, 1, bytes, stdout) == bytes);
    verify_fence_growth();
    strumdown_rt_thread_leave();
    return 0;
}
