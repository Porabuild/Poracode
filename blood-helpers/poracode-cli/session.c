// The one helper process that stays open between requests: its handle, its
// input and its output. Blood keeps no state of its own.
#include "system.h"

static int64_t held[3] = {-1, -1, -1};

int64_t pc_cli_session(uint32_t part) { return part < 3 ? held[part] : -1; }

void pc_cli_session_set(int64_t handle, int64_t input, int64_t output) {
    held[0] = handle;
    held[1] = input;
    held[2] = output;
}
