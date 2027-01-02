#if !defined(_WIN32) && !defined(__APPLE__) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
// Audited OS / OpenSSL 3 cryptographic primitives and atomic private-file I/O
// for the Blood desktop browser host, Chrome bridge, Chromium import, and
// usage-login secret store. Zero custom crypto implementations.
#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>
#else
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <openssl/evp.h>
#include <openssl/crypto.h>
#include <openssl/rand.h>
#endif

uint32_t pc_browser_aes256gcm_seal(
    const uint8_t *key, size_t key_len,
    const uint8_t *iv, size_t iv_len,
    const uint8_t *pt, size_t pt_len,
    uint8_t *ct, size_t ct_cap,
    uint8_t *tag, size_t tag_cap
) {
    if (key_len != 32 || iv_len != 12 || tag_cap != 16 || ct_cap < pt_len || pt_len > 16777216) return 0;
#ifdef _WIN32
    BCRYPT_ALG_HANDLE alg = NULL;
    BCRYPT_KEY_HANDLE hkey = NULL;
    uint32_t ok = 0;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_AES_ALGORITHM, NULL, 0) < 0) return 0;
    if (BCryptSetProperty(alg, BCRYPT_CHAINING_MODE, (PUCHAR)BCRYPT_CHAIN_MODE_GCM,
                          sizeof(BCRYPT_CHAIN_MODE_GCM), 0) >= 0 &&
        BCryptGenerateSymmetricKey(alg, &hkey, NULL, 0, (PUCHAR)key, 32, 0) >= 0) {
        BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO info;
        BCRYPT_INIT_AUTH_MODE_INFO(info);
        info.pbNonce = (PUCHAR)iv;
        info.cbNonce = 12;
        info.pbTag = tag;
        info.cbTag = 16;
        ULONG done = 0;
        uint8_t dummy = 0;
        PUCHAR in_ptr = pt_len ? (PUCHAR)pt : &dummy;
        PUCHAR out_ptr = pt_len ? ct : &dummy;
        if (BCryptEncrypt(hkey, in_ptr, (ULONG)pt_len, &info, NULL, 0, out_ptr, (ULONG)pt_len, &done, 0) >= 0 &&
            done == (ULONG)pt_len) {
            ok = 1;
        }
    }
    if (hkey) BCryptDestroyKey(hkey);
    BCryptCloseAlgorithmProvider(alg, 0);
    return ok;
#else
    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    if (!ctx) return 0;
    int len = 0, fin = 0;
    uint32_t ok = 0;
    if (EVP_EncryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) == 1 &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, 12, NULL) == 1 &&
        EVP_EncryptInit_ex(ctx, NULL, NULL, key, iv) == 1 &&
        (pt_len == 0 || EVP_EncryptUpdate(ctx, ct, &len, pt, (int)pt_len) == 1) &&
        EVP_EncryptFinal_ex(ctx, ct + len, &fin) == 1 &&
        (size_t)(len + fin) == pt_len &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, 16, tag) == 1) {
        ok = 1;
    }
    EVP_CIPHER_CTX_free(ctx);
    return ok;
#endif
}

uint32_t pc_browser_aes256gcm_open(
    const uint8_t *key, size_t key_len,
    const uint8_t *iv, size_t iv_len,
    const uint8_t *ct, size_t ct_len,
    const uint8_t *tag, size_t tag_len,
    uint8_t *pt, size_t pt_cap
) {
    if (key_len != 32 || iv_len != 12 || tag_len != 16 || pt_cap < ct_len || ct_len > 16777216) return 0;
#ifdef _WIN32
    BCRYPT_ALG_HANDLE alg = NULL;
    BCRYPT_KEY_HANDLE hkey = NULL;
    uint32_t ok = 0;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_AES_ALGORITHM, NULL, 0) < 0) return 0;
    if (BCryptSetProperty(alg, BCRYPT_CHAINING_MODE, (PUCHAR)BCRYPT_CHAIN_MODE_GCM,
                          sizeof(BCRYPT_CHAIN_MODE_GCM), 0) >= 0 &&
        BCryptGenerateSymmetricKey(alg, &hkey, NULL, 0, (PUCHAR)key, 32, 0) >= 0) {
        BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO info;
        BCRYPT_INIT_AUTH_MODE_INFO(info);
        info.pbNonce = (PUCHAR)iv;
        info.cbNonce = 12;
        info.pbTag = (PUCHAR)tag;
        info.cbTag = 16;
        ULONG done = 0;
        uint8_t dummy = 0;
        PUCHAR in_ptr = ct_len ? (PUCHAR)ct : &dummy;
        PUCHAR out_ptr = ct_len ? pt : &dummy;
        if (BCryptDecrypt(hkey, in_ptr, (ULONG)ct_len, &info, NULL, 0, out_ptr, (ULONG)ct_len, &done, 0) >= 0 &&
            done == (ULONG)ct_len) {
            ok = 1;
        }
    }
    if (hkey) BCryptDestroyKey(hkey);
    BCryptCloseAlgorithmProvider(alg, 0);
    return ok;
#else
    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    if (!ctx) return 0;
    int len = 0, fin = 0;
    uint32_t ok = 0;
    if (EVP_DecryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) == 1 &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, 12, NULL) == 1 &&
        EVP_DecryptInit_ex(ctx, NULL, NULL, key, iv) == 1 &&
        (ct_len == 0 || EVP_DecryptUpdate(ctx, pt, &len, ct, (int)ct_len) == 1) &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, 16, (void *)tag) == 1 &&
        EVP_DecryptFinal_ex(ctx, pt + len, &fin) == 1 &&
        (size_t)(len + fin) == ct_len) {
        ok = 1;
    }
    EVP_CIPHER_CTX_free(ctx);
    return ok;
#endif
}

uint32_t pc_browser_pbkdf2_sha1(
    const uint8_t *pw, size_t pw_len,
    const uint8_t *salt, size_t salt_len,
    uint32_t iters,
    uint8_t *out, size_t out_len
) {
    if (!iters || !out_len || out_len > 64 || pw_len > 4096 || salt_len > 256) return 0;
#ifdef _WIN32
    BCRYPT_ALG_HANDLE alg = NULL;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA1_ALGORITHM, NULL,
                                    BCRYPT_ALG_HANDLE_HMAC_FLAG) < 0) return 0;
    uint8_t empty = 0;
    NTSTATUS rc = BCryptDeriveKeyPBKDF2(
        alg,
        pw_len ? (PUCHAR)pw : &empty, (ULONG)pw_len,
        salt_len ? (PUCHAR)salt : &empty, (ULONG)salt_len,
        (ULONGLONG)iters, out, (ULONG)out_len, 0);
    BCryptCloseAlgorithmProvider(alg, 0);
    return rc >= 0 ? 1u : 0u;
#else
    return PKCS5_PBKDF2_HMAC_SHA1((const char *)pw, (int)pw_len,
                                  salt, (int)salt_len, (int)iters,
                                  (int)out_len, out) == 1 ? 1u : 0u;
#endif
}

uint32_t pc_browser_aes128cbc_open(
    const uint8_t *key, size_t key_len,
    const uint8_t *iv, size_t iv_len,
    const uint8_t *ct, size_t ct_len,
    uint8_t *pt, size_t pt_cap
) {
    if (key_len != 16 || iv_len != 16 || !ct_len || (ct_len % 16) != 0 ||
        ct_len > 16777216 || pt_cap < ct_len) return 0;
#ifdef _WIN32
    BCRYPT_ALG_HANDLE alg = NULL;
    BCRYPT_KEY_HANDLE hkey = NULL;
    uint32_t result = 0;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_AES_ALGORITHM, NULL, 0) < 0) return 0;
    if (BCryptSetProperty(alg, BCRYPT_CHAINING_MODE, (PUCHAR)BCRYPT_CHAIN_MODE_CBC,
                          sizeof(BCRYPT_CHAIN_MODE_CBC), 0) >= 0 &&
        BCryptGenerateSymmetricKey(alg, &hkey, NULL, 0, (PUCHAR)key, 16, 0) >= 0) {
        uint8_t iv_copy[16];
        memcpy(iv_copy, iv, 16);
        ULONG done = 0;
        if (BCryptDecrypt(hkey, (PUCHAR)ct, (ULONG)ct_len, NULL, iv_copy, 16,
                          pt, (ULONG)pt_cap, &done, BCRYPT_BLOCK_PADDING) >= 0) {
            result = (uint32_t)(done + 1);
        }
    }
    if (hkey) BCryptDestroyKey(hkey);
    BCryptCloseAlgorithmProvider(alg, 0);
    return result;
#else
    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    if (!ctx) return 0;
    int len = 0, fin = 0;
    uint32_t result = 0;
    if (EVP_DecryptInit_ex(ctx, EVP_aes_128_cbc(), NULL, key, iv) == 1 &&
        EVP_DecryptUpdate(ctx, pt, &len, ct, (int)ct_len) == 1 &&
        EVP_DecryptFinal_ex(ctx, pt + len, &fin) == 1) {
        // Return (plaintext_len + 1) so 0 unambiguously signals failure.
        result = (uint32_t)(len + fin + 1);
    }
    EVP_CIPHER_CTX_free(ctx);
    return result;
#endif
}

uint32_t pc_browser_hmac_sha256(
    const uint8_t *key, size_t kn,
    const uint8_t *message, size_t mn,
    uint8_t *output, size_t cap
) {
    if (!kn || kn > 256 || !mn || mn > 65536 || cap != 32) return 0;
#ifdef _WIN32
    BCRYPT_ALG_HANDLE alg = NULL;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, NULL,
                                    BCRYPT_ALG_HANDLE_HMAC_FLAG) < 0) return 0;
    NTSTATUS rc = BCryptHash(alg, (PUCHAR)key, (ULONG)kn, (PUCHAR)message, (ULONG)mn, output, 32);
    BCryptCloseAlgorithmProvider(alg, 0);
    return rc >= 0 ? 1u : 0u;
#else
    size_t out_len = 0;
    return EVP_Q_mac(NULL, "HMAC", NULL, "SHA256", NULL, key, kn,
                     message, mn, output, 32, &out_len) != NULL && out_len == 32 ? 1u : 0u;
#endif
}

uint32_t pc_browser_ct_equal(const uint8_t *left, size_t n, const uint8_t *right, size_t m) {
    if (!n || n != m || n > 512) return 0;
    volatile uint8_t diff = 0;
    for (size_t i = 0; i < n; ++i) diff |= (uint8_t)(left[i] ^ right[i]);
    return diff == 0 ? 1u : 0u;
}

#ifndef _WIN32
static int ensure_private_dirs(const char *path) {
    char buf[4096];
    size_t len = strlen(path);
    if (!len || len >= sizeof(buf)) return 0;
    memcpy(buf, path, len + 1);
    char *slash = strrchr(buf, '/');
    if (!slash || slash == buf) return 1;
    *slash = 0;
    for (char *p = buf + 1; *p; ++p) {
        if (*p == '/') {
            *p = 0;
            if (mkdir(buf, 0700) != 0 && errno != EEXIST) return 0;
            *p = '/';
        }
    }
    if (mkdir(buf, 0700) != 0 && errno != EEXIST) return 0;
    return 1;
}
#endif

uint32_t pc_browser_write_private_file(
    const uint8_t *path_in, size_t path_len,
    const uint8_t *data, size_t data_len
) {
    if (!path_len || path_len >= 4000 || memchr(path_in, 0, path_len) || data_len > 16777216) return 0;
    char path[4096];
    memcpy(path, path_in, path_len);
    path[path_len] = 0;
#ifdef _WIN32
    char tmp[4096];
    snprintf(tmp, sizeof(tmp), "%s.tmp.%lu", path, (unsigned long)GetCurrentProcessId());
    HANDLE h = CreateFileA(tmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return 0;
    DWORD written = 0;
    BOOL ok = (data_len == 0) || (WriteFile(h, data, (DWORD)data_len, &written, NULL) && written == (DWORD)data_len);
    CloseHandle(h);
    if (!ok || !MoveFileExA(tmp, path, MOVEFILE_REPLACE_EXISTING)) {
        DeleteFileA(tmp);
        return 0;
    }
    return 1;
#else
    if (!ensure_private_dirs(path)) return 0;
    uint8_t rnd[8];
    if (RAND_bytes(rnd, sizeof(rnd)) != 1) return 0;
    char tmp[4096];
    int n = snprintf(tmp, sizeof(tmp), "%s.tmp.%02x%02x%02x%02x%02x%02x%02x%02x", path,
                     rnd[0], rnd[1], rnd[2], rnd[3], rnd[4], rnd[5], rnd[6], rnd[7]);
    if (n <= 0 || (size_t)n >= sizeof(tmp)) return 0;
    int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (fd < 0) return 0;
    size_t off = 0;
    int ok = 1;
    while (off < data_len) {
        ssize_t w = write(fd, data + off, data_len - off);
        if (w < 0) {
            if (errno == EINTR) continue;
            ok = 0;
            break;
        }
        off += (size_t)w;
    }
    if (ok && fchmod(fd, 0600) != 0) ok = 0;
    if (close(fd) != 0) ok = 0;
    if (!ok || rename(tmp, path) != 0) {
        unlink(tmp);
        return 0;
    }
    return 1;
#endif
}
