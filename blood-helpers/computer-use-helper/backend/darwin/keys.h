#ifndef PORACODE_COMPUTER_USE_DARWIN_KEYS_H
#define PORACODE_COMPUTER_USE_DARWIN_KEYS_H
#include "../input.h"
#include <CoreGraphics/CoreGraphics.h>
bool cu_keycode(uint32_t token, CGKeyCode *code, uint32_t *modifiers);
#endif
