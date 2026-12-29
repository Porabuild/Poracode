#ifndef CU_MOCK_FIXTURE_H
#define CU_MOCK_FIXTURE_H
#include "../input.h"
#include <stdlib.h>
#include <string.h>
#include <stdatomic.h>
#include <stdio.h>
#ifdef _WIN32
#include <windows.h>
static void tick(void) { Sleep(10); }
#else
#include <unistd.h>
static void tick(void) { usleep(10000); }
#endif

static bool mode(const char *name) {
    const char *scenario = getenv("CU_TEST_SCENARIO");
    return scenario && !strcmp(scenario, name);
}

bool cu_observation_count_ok(void);
#endif
