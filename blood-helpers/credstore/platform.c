// No protocol parsing or file access here. The caller owns all buffers.
// Return the byte count or a small negative status. Never return OS diagnostics.
#include <stdint.h>
#include <stddef.h>
#include <string.h>
#ifdef __APPLE__
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#elif defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dpapi.h>
#endif

enum { UNAVAILABLE = -1, MISSING = -2, INVALID = -3, COLLISION = -4 };

int32_t pc_keychain(uint8_t op, const uint8_t *service, size_t ns,
                    const uint8_t *account, size_t na, const uint8_t *input,
                    size_t n, uint8_t *output, size_t cap) {
#ifdef __APPLE__
    CFStringRef s = CFStringCreateWithBytes(NULL, service, ns, kCFStringEncodingUTF8, false);
    CFStringRef a = CFStringCreateWithBytes(NULL, account, na, kCFStringEncodingUTF8, false);
    CFMutableDictionaryRef query = CFDictionaryCreateMutable(
        NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    CFDataRef data = NULL;
    CFTypeRef found = NULL;
    int32_t result = UNAVAILABLE;
    OSStatus status = errSecParam;
    if (!query || !s || !a) goto done;
    CFDictionarySetValue(query, kSecClass, kSecClassGenericPassword);
    CFDictionarySetValue(query, kSecAttrService, s);
    CFDictionarySetValue(query, kSecAttrAccount, a);
    if (op == 0) {
        CFDictionarySetValue(query, kSecReturnData, kCFBooleanTrue);
        status = SecItemCopyMatching(query, &found);
        if (status == errSecSuccess) {
            if (!found || CFGetTypeID(found) != CFDataGetTypeID() ||
                (size_t)CFDataGetLength(found) > cap) {
                result = INVALID;
            } else {
                result = (int32_t)CFDataGetLength(found);
                if (result > 0) memcpy(output, CFDataGetBytePtr(found), result);
            }
            goto done;
        }
    } else if (op == 1 || op == 3) {
        data = CFDataCreate(NULL, input, n);
        if (!data) goto done;
        CFDictionarySetValue(query, kSecValueData, data);
        status = SecItemAdd(query, NULL);
        // Only the narrowly scoped generic password writer may replace data.
        if (status == errSecDuplicateItem && op == 3) {
            CFDictionaryRemoveValue(query, kSecValueData);
            const void *keys[] = { kSecValueData }, *values[] = { data };
            CFDictionaryRef delta = CFDictionaryCreate(NULL, keys, values, 1,
                &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
            if (!delta) goto done;
            status = SecItemUpdate(query, delta);
            CFRelease(delta);
        }
    } else if (op == 2) {
        status = SecItemDelete(query);
    }
    if (status == errSecSuccess) result = 0;
    else if (status == errSecItemNotFound) result = MISSING;
    else if (status == errSecDuplicateItem && op == 1) result = COLLISION;
done:
    if (found) CFRelease(found);
    if (data) CFRelease(data);
    if (query) CFRelease(query);
    if (a) CFRelease(a);
    if (s) CFRelease(s);
    return result;
#else
    return UNAVAILABLE;
#endif
}

int32_t pc_dpapi(uint8_t protect, const uint8_t *input, size_t n,
                 uint8_t *output, size_t cap) {
#ifdef _WIN32
    if (n > UINT32_MAX) return INVALID;
    DATA_BLOB src = { (DWORD)n, (BYTE *)input }, dst = {0};
    BOOL ok = protect
        ? CryptProtectData(&src, NULL, NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &dst)
        : CryptUnprotectData(&src, NULL, NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &dst);
    int32_t result = UNAVAILABLE;
    if (ok && dst.pbData) {
        if (dst.cbData <= cap) {
            memcpy(output, dst.pbData, dst.cbData);
            result = (int32_t)dst.cbData;
        } else result = INVALID;
    }
    if (dst.pbData) {
        SecureZeroMemory(dst.pbData, dst.cbData);
        LocalFree(dst.pbData);
    }
    return result;
#else
    return UNAVAILABLE;
#endif
}
