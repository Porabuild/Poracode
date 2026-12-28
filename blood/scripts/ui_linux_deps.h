// Clang emits the same ELF .deplibs records without enabling GNU inline
// assembly in third-party Blood packages. The UI manifest remains the allowlist.
// UPSTREAM(blood/linux-deplibs): UI_LINUX_DEP_LIB emits dependency records through the Clang pragma.
#pragma once
#if defined(__linux__) && defined(__clang__) && __has_include("ui_linux.h")
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include "ui_linux.h"
#undef UI_LINUX_DEP_LIB
#define PORACODE_DEPENDENCY(value) _Pragma(#value)
#define UI_LINUX_DEP_LIB(value) PORACODE_DEPENDENCY(comment(lib, value))
#endif
