#ifndef PORACODE_COMPUTER_USE_GUARD_H
#define PORACODE_COMPUTER_USE_GUARD_H
#include "../../desktop.h"
#include <sys/types.h>

enum {
    GUARD_READY = 1,
    GUARD_LOCAL = 2,
    GUARD_DISPLAY = 3,
    GUARD_EXITED = 4,
    GUARD_CONSUME = 5,
    GUARD_INVALID = 6
};

bool cu_screen_locked(void);
bool cu_signed(void);
bool cu_interrupted(uint64_t token);
bool cu_guard_alive(void);
int32_t pc_cu_guard_relock(void);
void cu_clear_trigger(bool clear);
int cu_listen(void);
void cu_close_listener(void);
int cu_accept(void);
int cu_write_reply(const uint8_t *, size_t);
char *cu_brightness_snapshot(bool enabled);
void cu_brightness(const char *json, bool dim);

#define CU_TRIGGER_TAG INT64_C(0x504c4355)
#endif
