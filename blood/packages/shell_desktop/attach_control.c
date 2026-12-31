#if !defined(_WIN32) && !defined(__APPLE__) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
// The same system providers used by the native transport. Only the fixed
// host-control HMAC-SHA256 operation crosses this boundary.
#include <stdint.h>
#include <stddef.h>
#ifdef _WIN32
#include <windows.h>
#include <bcrypt.h>
#elif defined(__APPLE__)
#include <CommonCrypto/CommonHMAC.h>
#else
#include <openssl/evp.h>
#endif

uint32_t pc_control_mac(const uint8_t *key, size_t kn, const uint8_t *message, size_t n,
                        uint8_t *output, size_t cap) {
    if (kn != 32 || cap != 32 || !n || n > 32768) return 0;
#ifdef _WIN32
    BCRYPT_ALG_HANDLE alg;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, NULL,
                                    BCRYPT_ALG_HANDLE_HMAC_FLAG) < 0) return 0;
    NTSTATUS rc = BCryptHash(alg, (PUCHAR)key, 32, (PUCHAR)message, (ULONG)n, output, 32);
    BCryptCloseAlgorithmProvider(alg, 0);
    return rc >= 0;
#elif defined(__APPLE__)
    CCHmac(kCCHmacAlgSHA256, key, kn, message, n, output);
    return 1;
#else
    size_t len = 0;
    return EVP_Q_mac(NULL, "HMAC", NULL, "SHA256", NULL, key, 32, message, n,
                     output, 32, &len) != NULL && len == 32;
#endif
}

uint32_t pc_control_equal(const uint8_t *left, size_t n, const uint8_t *right, size_t m) {
    if (n != 32 || m != 32) return 0;
    volatile uint8_t difference = 0;
    for (size_t i = 0; i < 32; ++i) difference |= left[i] ^ right[i];
    return difference == 0;
}

#ifndef _WIN32
#include <sys/stat.h>
#include <unistd.h>
#include <string.h>
#endif

// Blood brackets this check with descriptor and named identity comparisons.
uint32_t pc_private_file(const uint8_t *input, size_t n) {
#ifdef _WIN32
    (void)input;
    (void)n;
    return 1;
#else
    char path[32768];
    if (!n || n >= sizeof(path) || memchr(input, 0, n)) return 0;
    memcpy(path, input, n);
    path[n] = 0;
    struct stat info;
    return lstat(path, &info) == 0 && S_ISREG(info.st_mode) && info.st_nlink == 1 &&
           info.st_uid == getuid() && !(info.st_mode & 077);
#endif
}
