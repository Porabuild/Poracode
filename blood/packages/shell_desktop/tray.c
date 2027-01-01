#ifndef _WIN32
#define _GNU_SOURCE
#endif
#if !defined(__APPLE__)
#include "tray.h"
#if defined(_WIN32)
#include "tray_windows.h"
#elif defined(__linux__)
#include "tray_linux.h"
#endif
#endif
