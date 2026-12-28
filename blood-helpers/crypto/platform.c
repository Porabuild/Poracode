// OS primitives only. No fallback algorithms or policy decisions.
// mode 1 is reserved for the RFC 6455 handshake, 2 is SHA-256, 3 is HMAC.
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#include <CommonCrypto/CommonHMAC.h>
#include <CommonCrypto/CommonRandom.h>
#elif defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>
#else
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#if OPENSSL_VERSION_MAJOR < 3
#error OpenSSL 3 or newer is required
#endif
#endif
#ifndef _WIN32
#include <errno.h>
#include <unistd.h>
#endif

// One read of an open file. Zero is the end, negative a failure.
static int64_t read_file(int64_t file, uint8_t *out, size_t size) {
#ifdef _WIN32
    DWORD count = 0;
    return ReadFile((HANDLE)(intptr_t)file, out, (DWORD)size, &count, NULL) ? (int64_t)count : -1;
#else
    ssize_t count;
    do { count = read((int)file, out, size); } while (count < 0 && errno == EINTR);
    return count;
#endif
}

// A running SHA-256. The caller ends every state that it opened.
struct running {
#ifdef __APPLE__
    CC_SHA256_CTX state;
#elif defined(_WIN32)
    BCRYPT_ALG_HANDLE alg;
    BCRYPT_HASH_HANDLE state;
#else
    EVP_MD_CTX *state;
#endif
};

int64_t pc_digest_open(void) {
    struct running *run = calloc(1, sizeof *run);
    if (!run) return 0;
#ifdef __APPLE__
    int ok = CC_SHA256_Init(&run->state);
#elif defined(_WIN32)
    int ok = BCryptOpenAlgorithmProvider(&run->alg, BCRYPT_SHA256_ALGORITHM, NULL, 0) >= 0;
    if (ok && BCryptCreateHash(run->alg, &run->state, NULL, 0, NULL, 0, 0) < 0) { BCryptCloseAlgorithmProvider(run->alg, 0); ok = 0; }
#else
    int ok = (run->state = EVP_MD_CTX_new()) && EVP_DigestInit_ex(run->state, EVP_sha256(), NULL) == 1;
    if (!ok) EVP_MD_CTX_free(run->state);
#endif
    if (!ok) { free(run); return 0; }
    return (int64_t)(intptr_t)run;
}

int32_t pc_digest_add(int64_t handle, const uint8_t *data, size_t size) {
    struct running *run = (struct running *)(intptr_t)handle;
    if (!run || size > INT32_MAX) return 0;
    if (!size) return 1;
#ifdef __APPLE__
    return CC_SHA256_Update(&run->state, data, (CC_LONG)size);
#elif defined(_WIN32)
    return BCryptHashData(run->state, (PUCHAR)data, (ULONG)size, 0) >= 0;
#else
    return EVP_DigestUpdate(run->state, data, size) == 1;
#endif
}

int32_t pc_digest_end(int64_t handle, uint8_t *out, size_t size) {
    struct running *run = (struct running *)(intptr_t)handle;
    if (!run) return 0;
#ifdef __APPLE__
    int32_t ok = size == 32 && CC_SHA256_Final(out, &run->state);
#elif defined(_WIN32)
    int32_t ok = size == 32 && BCryptFinishHash(run->state, out, (ULONG)size, 0) >= 0;
    BCryptDestroyHash(run->state);
    BCryptCloseAlgorithmProvider(run->alg, 0);
#else
    unsigned written = 0;
    int32_t ok = size == 32 && EVP_DigestFinal_ex(run->state, out, &written) == 1 && written == size;
    EVP_MD_CTX_free(run->state);
#endif
    free(run);
    return ok;
}

// SHA-256 of an open file from its position to its end.
int32_t pc_digest_file(int64_t file, uint8_t *out, size_t size) {
    uint8_t buffer[65536];
    int64_t count = -1, run = pc_digest_open();
    if (!run) return 0;
    while ((count = read_file(file, buffer, sizeof(buffer))) > 0)
        if (!pc_digest_add(run, buffer, (size_t)count)) { count = -1; break; }
    return pc_digest_end(run, out, size) && count == 0;
}

int32_t pc_random(uint8_t *out, size_t count) {
    if (!count || count > INT32_MAX) return 0;
#ifdef __APPLE__
    return CCRandomGenerateBytes(out, count) == kCCSuccess;
#elif defined(_WIN32)
    return BCryptGenRandom(NULL, out, (ULONG)count, BCRYPT_USE_SYSTEM_PREFERRED_RNG) >= 0;
#else
    return RAND_bytes(out, (int)count) == 1;
#endif
}

int32_t pc_digest(uint8_t mode, const uint8_t *key, size_t key_len,
                  const uint8_t *input, size_t n, uint8_t *out, size_t size) {
    if (mode < 1 || mode > 3 || size != (mode == 1 ? 20 : 32) ||
        n > UINT32_MAX || key_len > UINT32_MAX || (mode == 3 && !key_len)) return 0;
    if (!input) input = (const uint8_t *)"";
#ifdef __APPLE__
    if (mode == 3) {
        CCHmac(kCCHmacAlgSHA256, key, key_len, input, n, out);
        return 1;
    }
    if (mode == 1) return CC_SHA1(input, (CC_LONG)n, out) != NULL;
    return CC_SHA256(input, (CC_LONG)n, out) != NULL;
#elif defined(_WIN32)
    BCRYPT_ALG_HANDLE alg = NULL;
    if (BCryptOpenAlgorithmProvider(&alg, mode == 1 ? BCRYPT_SHA1_ALGORITHM :
          BCRYPT_SHA256_ALGORITHM, NULL, mode == 3 ? BCRYPT_ALG_HANDLE_HMAC_FLAG : 0) < 0) return 0;
    NTSTATUS status = BCryptHash(alg, mode == 3 ? (PUCHAR)key : NULL,
        mode == 3 ? (ULONG)key_len : 0, (PUCHAR)input, (ULONG)n, out, (ULONG)size);
    BCryptCloseAlgorithmProvider(alg, 0);
    return status >= 0;
#else
    size_t written = 0;
    if (mode == 3) return EVP_Q_mac(NULL, "HMAC", NULL, "SHA256", NULL,
        key, key_len, input, n, out, size, &written) != NULL && written == size;
    return EVP_Q_digest(NULL, mode == 1 ? "SHA1" : "SHA256", NULL, input, n,
                        out, &written) == 1 && written == size;
#endif
}

int32_t pc_equal(const uint8_t *a, size_t na, const uint8_t *b, size_t nb) {
    if (na != nb) return 0;
    if (!na) return 1;
#ifdef __APPLE__
    return timingsafe_bcmp(a, b, na) == 0;
#elif defined(_WIN32)
    // BCrypt has no byte-comparison entry point. Visit every byte even on
    // mismatch. Volatile access prevents short-circuit substitutions.
    const volatile uint8_t *left = a, *right = b;
    uint8_t diff = 0;
    for (size_t i = 0; i < na; ++i) diff |= left[i] ^ right[i];
    return diff == 0;
#else
    return CRYPTO_memcmp(a, b, na) == 0;
#endif
}
