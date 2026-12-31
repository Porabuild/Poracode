// Streams of the locked zlib sources. One object compresses or expands.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#endif
#include "zlib.h"
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct { z_stream z; gz_header head; int writes; } Gzip;

int64_t pc_gz_open(uint8_t writes) {
    Gzip *g = calloc(1, sizeof *g);
    if (!g) return 0;
    g->writes = writes;
    g->head.os = 255;
    int rc;
    if (writes == 1) {
        rc = deflateInit2(&g->z, 6, Z_DEFLATED, 31, 8, Z_DEFAULT_STRATEGY);
        if (rc == Z_OK) rc = deflateSetHeader(&g->z, &g->head);
    } else if (writes == 2) {
        rc = inflateInit2(&g->z, 15);
    } else if (writes == 3) {
        rc = inflateInit2(&g->z, -15);
    } else {
        rc = inflateInit2(&g->z, 31);
    }
    if (rc != Z_OK) { free(g); return 0; }
    return (int64_t)(intptr_t)g;
}
void pc_gz_close(Gzip *g) {
    if (!g) return;
    if (g->writes == 1) deflateEnd(&g->z); else inflateEnd(&g->z);
    free(g);
}
// Start the next member of a file with several.
int32_t pc_gz_again(Gzip *g) { return inflateReset(&g->z) == Z_OK; }

// Bytes written to `out`, with the bytes taken from `in` in `used`. Negative:
// -1 not gzip, -2 damaged data, -3 wrong checksum or size. `ended` is set at
// the end of a member.
int64_t pc_gz_run(Gzip *g, const uint8_t *in, size_t size, uint8_t *out, size_t room, uint8_t finish, int64_t *used, uint8_t *ended) {
    uInt take = size > INT_MAX ? INT_MAX : (uInt)size, give = room > INT_MAX ? INT_MAX : (uInt)room;
    g->z.next_in = (Bytef *)in;
    g->z.avail_in = take;
    g->z.next_out = out;
    g->z.avail_out = give;
    int last = finish && take == size;
    int rc = (g->writes == 1) ? deflate(&g->z, last ? Z_FINISH : Z_NO_FLUSH) : inflate(&g->z, Z_NO_FLUSH);
    *used = take - g->z.avail_in;
    *ended = rc == Z_STREAM_END;
    if (rc == Z_OK || rc == Z_STREAM_END || rc == Z_BUF_ERROR) return give - g->z.avail_out;
    const char *why = g->z.msg ? g->z.msg : "";
    if (!strcmp(why, "incorrect data check") || !strcmp(why, "incorrect length check")) return -3;
    return !strcmp(why, "incorrect header check") || !strcmp(why, "unknown compression method") ||
           !strcmp(why, "unknown header flags set") || !strcmp(why, "header crc mismatch") ? -1 : -2;
}
