// A SHA-256 whose bytes come in parts, from the library of the system. The
// shared crypto module covers whole texts and files.
#include <stdlib.h>
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#elif defined(_WIN32)
#include "win32.h"
#include <bcrypt.h>
#else
#include <openssl/evp.h>
#endif
#include "system.h"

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

int64_t pc_cli_digest_open(void) {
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

int32_t pc_cli_digest_add(int64_t handle, const uint8_t *data, size_t size) {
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

int32_t pc_cli_digest_end(int64_t handle, uint8_t *out, size_t size) {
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
