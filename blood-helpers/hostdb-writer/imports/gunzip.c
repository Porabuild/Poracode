// What a gzip stream of gzip.c is doing. The stream is the first member of the
// object that gzip.c gives out. The state is that of the locked zlib sources.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#endif
#include "zutil.h"
#include "inftrees.h"
#include "inflate.h"
#include <stdint.h>
#include <string.h>

// How much of the last output buffer is unused. A wrong checksum is found
// together with the last bytes of the text, which count all the same.
int64_t pc_gz_room(const z_stream *z) { return z->avail_out; }
// 1 while the compressed text itself is read, 0 before and behind it. 2 after
// a header whose own checksum is wrong.
int32_t pc_gz_place(const z_stream *z) {
    if (z->msg && !strcmp(z->msg, "header crc mismatch")) return 2;
    inflate_mode mode = ((const struct inflate_state *)z->state)->mode;
    return mode >= TYPE && mode < CHECK;
}
