#ifndef CU_EXPECT_H
#define CU_EXPECT_H
#include <stdio.h>
#include <stdlib.h>

// Deliberate negative tests must not start a system crash report.
static inline void failed(const char *test, int line) {
    fprintf(stderr, "Assertion failed at line %d: %s\n", line, test);
    exit(86);
}
#define EXPECT(expr) ((expr) ? (void)0 : failed(#expr, __LINE__))
#endif
