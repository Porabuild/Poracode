// ABI mirrored by native.blood. Handle operations return -errno or a policy
// refusal, and a nonnegative result on success. Never truncate a name.
#pragma once
#include <stdint.h>
#include <stddef.h>

enum { PC_DIRECTORY, PC_READ, PC_WRITE, PC_CREATE, PC_ENTER };
enum {
    PC_ESCAPE = -10001, PC_REPARSE = -10002, PC_INVALID = -10003,
    PC_WRONG_KIND = -10004, PC_UNSUPPORTED = -10005
};
typedef struct {
    int64_t kind;
    uint64_t size;
    int64_t seconds, nanoseconds;
    uint64_t device, inode, mode;
} pc_path_info;
