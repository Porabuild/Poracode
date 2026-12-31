#include "keys.h"
#include <Carbon/Carbon.h>
#include <pthread.h>
#include <string.h>

// The TIS entry points are process-global. Serialise the query itself, not
// only writes to the cache. Keypad keys must not displace main-row digits.
static pthread_mutex_t layout_lock = PTHREAD_MUTEX_INITIALIZER;
static CFStringRef source_id;
static uint16_t characters[65536];

static bool keypad(uint16_t code) {
    return code == 65 || code == 67 || code == 69 || code == 71 || code == 75 || code == 76 || code == 78 ||
           (code >= 81 && code <= 89) || code == 91 || code == 92;
}

static void populate(const UCKeyboardLayout *layout) {
    memset(characters, 0, sizeof(characters));
    UInt32 kind = LMGetKbdType();
    static const uint32_t states[] = {0, shiftKey, optionKey, shiftKey | optionKey};
    static const uint32_t flags[] = {0, CU_SHIFT, CU_ALT, CU_SHIFT | CU_ALT};
    for (size_t j = 0; j < 4; j++) {
        for (uint16_t key = 0; key < 128; key++) {
            if (keypad(key)) continue;
            UInt32 dead = 0;
            UniChar text[8];
            UniCharCount n = 0;
            OSStatus status = UCKeyTranslate(layout, key, kUCKeyActionDown, states[j] >> 8, kind,
                                             kUCKeyTranslateNoDeadKeysMask, &dead, 8, &n, text);
            if (status || n != 1 || text[0] < 32 || (text[0] >= 127 && text[0] <= 159)) continue;
            if (!characters[text[0]]) characters[text[0]] = (uint16_t)((key + 1) | (flags[j] << 8));
        }
    }
}

static uint16_t lookup(uint32_t scalar) {
    if (scalar > UINT16_MAX) return 0;
    pthread_mutex_lock(&layout_lock);
    TISInputSourceRef source = TISCopyCurrentKeyboardLayoutInputSource();
    uint16_t answer = 0;
    if (source) {
        CFStringRef id = TISGetInputSourceProperty(source, kTISPropertyInputSourceID);
        if (id && (!source_id || !CFEqual(id, source_id))) {
            CFDataRef data = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData);
            if (data && CFDataGetLength(data) >= (CFIndex)sizeof(UCKeyboardLayout)) {
                populate((const UCKeyboardLayout *)CFDataGetBytePtr(data));
                if (source_id) CFRelease(source_id);
                source_id = CFRetain(id);
            }
        }
        if (source_id && id && CFEqual(id, source_id)) answer = characters[scalar];
        CFRelease(source);
    }
    pthread_mutex_unlock(&layout_lock);
    return answer;
}

bool cu_keycode(uint32_t token, CGKeyCode *code, uint32_t *modifiers) {
    static const uint16_t named[] = {36,  48,  53,  49,  51,  117, 114, 57, 123, 126, 124,
                                     125, 115, 119, 116, 121, 47,  43,  44, 27,  24};
    static const uint16_t fn[] = {122, 120, 99,  118, 96,  97,  98, 100, 101, 109,
                                  103, 111, 105, 107, 113, 106, 64, 79,  80,  90};
    static const uint16_t kp[] = {82, 83, 84, 85, 86, 87, 88, 89, 91, 92};
    if (token >= CU_KP && token < CU_KP + 10)
        *code = kp[token - CU_KP];
    else if (token >= CU_FN && token < CU_FN + 20)
        *code = fn[token - CU_FN];
    else if (token >= CU_NAMED && token < CU_NAMED + 21) {
        *code = named[token - CU_NAMED];
        if (token == CU_NAMED + 20) *modifiers |= CU_SHIFT;
    } else {
        uint16_t mapping = lookup(token);
        if (mapping) {
            *code = (mapping & 255) - 1;
            *modifiers |= mapping >> 8;
            return true;
        }
        static const char normal[] = "asdfhgzxcv bqweryt123465=97-80]ou[ip lj'k;\\,/nm.  `";
        static const char shifted[] = "ASDFHGZXCV BQWERYT!@#$^%+(&_*)}OU{IP LJ\"K:|<?NM>  ~";
        if (!token || token > 127 || token == ' ') return false;
        const char *found = strchr(normal, (int)token);
        if (found)
            *code = (CGKeyCode)(found - normal);
        else {
            found = strchr(shifted, (int)token);
            if (!found) return false;
            *code = (CGKeyCode)(found - shifted);
            *modifiers |= CU_SHIFT;
        }
    }
    return true;
}
