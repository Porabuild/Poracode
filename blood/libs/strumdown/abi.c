#ifdef STATIC_LINK
#include "strumdown-static.h"
#else
#include "strumdown.h"
#endif
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(void) {
    (void)strumdown_rt_thread_enter();
    assert(strumdown_abi_version() == 1);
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
    assert(strumdown_rt_last_trap_code() == 0);
    assert(fwrite(nodes, sizeof(*nodes), count, stdout) == count);
    assert(fwrite(text, 1, bytes, stdout) == bytes);
    strumdown_rt_thread_leave();
    return 0;
}
