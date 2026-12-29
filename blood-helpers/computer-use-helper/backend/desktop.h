#ifndef PORACODE_COMPUTER_USE_DESKTOP_H
#define PORACODE_COMPUTER_USE_DESKTOP_H
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include <math.h>

static inline int32_t cu_pixel(double n) {
    return isfinite(n) ? (int32_t)fmax(INT32_MIN, fmin(INT32_MAX, round(n))) : 0;
}

// C owns transient OS handles. Blood owns all policy, string conversion,
// matching and serialization. Each successful query transfers one list.
typedef struct {
    int32_t x, y, width, height;
} CuRect;
typedef struct {
    int32_t x, y;
} CuPoint;
typedef struct {
    int64_t id;
    CuRect frame;
    uint32_t pid, flags;
} CuWindow;

enum { CU_MINIMIZED = 1, CU_FOREGROUND = 2, CU_ATSPI = 4, CU_NO_MINIMIZED = 8, CU_NO_PID = 16 };

typedef struct {
    CuWindow info;
    char *app, *name, *title;
} CuEntry;

typedef struct {
    size_t count, capacity;
    CuEntry *rows;
    bool failed;
} CuList;

#ifdef __cplusplus
extern "C" {
#endif
const char *cu_directory(void);
int32_t pc_cu_cancelled(uint64_t);
int32_t cu_diagnostic(uint64_t token, int32_t status, const char *detail);
uint32_t pc_cu_probe(void);
void cu_append(CuList *, const CuWindow *, const char *app, const char *name, const char *title);
void cu_enumerate(CuList *, bool catalog, int64_t target, uint64_t token);
int32_t cu_launch(const char *, bool foreground, uint64_t token);
#ifdef __cplusplus
}
#endif
#endif
