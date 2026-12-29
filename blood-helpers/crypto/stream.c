// SHA-256 of data that arrives in parts, by the same system libraries as platform.c.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>
#elif defined(__APPLE__)
#include <CommonCrypto/CommonDigest.h>
#else
#include <openssl/evp.h>
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

typedef struct {
#ifdef _WIN32
    BCRYPT_ALG_HANDLE alg;
    BCRYPT_HASH_HANDLE state;
#elif defined(__APPLE__)
    CC_SHA256_CTX state;
#else
    EVP_MD_CTX *state;
#endif
} Hash;

static void release(Hash *h) {
#ifdef _WIN32
    if (h->state) BCryptDestroyHash(h->state);
    if (h->alg) BCryptCloseAlgorithmProvider(h->alg, 0);
#elif !defined(__APPLE__)
    EVP_MD_CTX_free(h->state);
#endif
    free(h);
}

// Zero when the system refuses.
int64_t pc_hash_open(void) {
    Hash *h = calloc(1, sizeof *h);
    if (!h) return 0;
#ifdef _WIN32
    int ok = BCryptOpenAlgorithmProvider(&h->alg, BCRYPT_SHA256_ALGORITHM, NULL, 0) >= 0 &&
             BCryptCreateHash(h->alg, &h->state, NULL, 0, NULL, 0, 0) >= 0;
#elif defined(__APPLE__)
    int ok = CC_SHA256_Init(&h->state);
#else
    h->state = EVP_MD_CTX_new();
    int ok = h->state && EVP_DigestInit_ex(h->state, EVP_sha256(), NULL) == 1;
#endif
    if (ok) return (int64_t)(intptr_t)h;
    release(h);
    return 0;
}

int32_t pc_hash_add(Hash *h, const uint8_t *data, size_t size) {
    while (size) {
        uint32_t part = size > 1u << 30 ? 1u << 30 : (uint32_t)size;
#ifdef _WIN32
        if (BCryptHashData(h->state, (PUCHAR)data, part, 0) < 0) return 0;
#elif defined(__APPLE__)
        if (!CC_SHA256_Update(&h->state, data, part)) return 0;
#else
        if (EVP_DigestUpdate(h->state, data, part) != 1) return 0;
#endif
        data += part;
        size -= part;
    }
    return 1;
}

// The digest in 32 bytes. An empty buffer only frees the state.
int32_t pc_hash_end(Hash *h, uint8_t *out, size_t size) {
    int ok = 0;
    if (size == 32) {
#ifdef _WIN32
        ok = BCryptFinishHash(h->state, out, 32, 0) >= 0;
#elif defined(__APPLE__)
        ok = CC_SHA256_Final(out, &h->state);
#else
        unsigned written = 0;
        ok = EVP_DigestFinal_ex(h->state, out, &written) == 1 && written == 32;
#endif
    }
    release(h);
    return ok;
}
