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
#include <sddl.h>
#else
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <openssl/evp.h>
#include <openssl/crypto.h>
#include <openssl/rand.h>
#endif

enum {
    PC_BROWSER_CRYPTO_MAX_DATA = 16777216,
    PC_BROWSER_PRIVATE_FILE_MAX = 67108864,
    PC_BROWSER_PBKDF2_MAX_ITERS = 10000000
};

uint32_t pc_browser_aes256gcm_seal(
    const uint8_t *key, size_t key_len,
    const uint8_t *iv, size_t iv_len,
    const uint8_t *pt, size_t pt_len,
    uint8_t *ct, size_t ct_cap,
    uint8_t *tag, size_t tag_cap
) {
    if (key_len != 32 || iv_len != 12 || tag_cap != 16 || ct_cap < pt_len ||
        pt_len > PC_BROWSER_CRYPTO_MAX_DATA) return 0;
    uint8_t dummy = 0;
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
        PUCHAR in_ptr = pt_len ? (PUCHAR)pt : &dummy;
        PUCHAR out_ptr = pt_len ? ct : &dummy;
        if (BCryptEncrypt(hkey, in_ptr, (ULONG)pt_len, &info, NULL, 0,
                          out_ptr, (ULONG)pt_len, &done, 0) >= 0 &&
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
    const uint8_t *in_ptr = pt_len ? pt : &dummy;
    uint8_t *out_ptr = pt_len ? ct : &dummy;
    if (EVP_EncryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) == 1 &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, 12, NULL) == 1 &&
        EVP_EncryptInit_ex(ctx, NULL, NULL, key, iv) == 1 &&
        (pt_len == 0 || EVP_EncryptUpdate(ctx, out_ptr, &len, in_ptr, (int)pt_len) == 1) &&
        EVP_EncryptFinal_ex(ctx, out_ptr + len, &fin) == 1 &&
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
    if (key_len != 32 || iv_len != 12 || tag_len != 16 || pt_cap < ct_len ||
        ct_len > PC_BROWSER_CRYPTO_MAX_DATA) return 0;
    uint8_t dummy = 0;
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
        PUCHAR in_ptr = ct_len ? (PUCHAR)ct : &dummy;
        PUCHAR out_ptr = ct_len ? pt : &dummy;
        if (BCryptDecrypt(hkey, in_ptr, (ULONG)ct_len, &info, NULL, 0,
                          out_ptr, (ULONG)ct_len, &done, 0) >= 0 &&
            done == (ULONG)ct_len) {
            ok = 1;
        }
    }
    if (!ok && ct_len) SecureZeroMemory(pt, ct_len);
    if (hkey) BCryptDestroyKey(hkey);
    BCryptCloseAlgorithmProvider(alg, 0);
    return ok;
#else
    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    if (!ctx) return 0;
    int len = 0, fin = 0;
    uint32_t ok = 0;
    const uint8_t *in_ptr = ct_len ? ct : &dummy;
    uint8_t *out_ptr = ct_len ? pt : &dummy;
    if (EVP_DecryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) == 1 &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, 12, NULL) == 1 &&
        EVP_DecryptInit_ex(ctx, NULL, NULL, key, iv) == 1 &&
        (ct_len == 0 || EVP_DecryptUpdate(ctx, out_ptr, &len, in_ptr, (int)ct_len) == 1) &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, 16, (void *)tag) == 1 &&
        EVP_DecryptFinal_ex(ctx, out_ptr + len, &fin) == 1 &&
        (size_t)(len + fin) == ct_len) {
        ok = 1;
    }
    if (!ok && ct_len) OPENSSL_cleanse(pt, ct_len);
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
    if (!iters || iters > PC_BROWSER_PBKDF2_MAX_ITERS || !out_len || out_len > 64 ||
        pw_len > 4096 || salt_len > 256) return 0;
    uint8_t empty = 0;
#ifdef _WIN32
    BCRYPT_ALG_HANDLE alg = NULL;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA1_ALGORITHM, NULL,
                                    BCRYPT_ALG_HANDLE_HMAC_FLAG) < 0) return 0;
    NTSTATUS rc = BCryptDeriveKeyPBKDF2(
        alg,
        pw_len ? (PUCHAR)pw : &empty, (ULONG)pw_len,
        salt_len ? (PUCHAR)salt : &empty, (ULONG)salt_len,
        (ULONGLONG)iters, out, (ULONG)out_len, 0);
    BCryptCloseAlgorithmProvider(alg, 0);
    return rc >= 0 ? 1u : 0u;
#else
    const char *pw_ptr = pw_len ? (const char *)pw : (const char *)&empty;
    const uint8_t *salt_ptr = salt_len ? salt : &empty;
    return PKCS5_PBKDF2_HMAC_SHA1(pw_ptr, (int)pw_len,
                                  salt_ptr, (int)salt_len, (int)iters,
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
        ct_len > PC_BROWSER_CRYPTO_MAX_DATA || pt_cap < ct_len) return 0;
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
                          pt, (ULONG)ct_len, &done, BCRYPT_BLOCK_PADDING) >= 0) {
            result = (uint32_t)(done + 1);
        }
    }
    if (!result) SecureZeroMemory(pt, ct_len);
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
        result = (uint32_t)(len + fin + 1);
    }
    if (!result) OPENSSL_cleanse(pt, ct_len);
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
#ifdef _WIN32
    volatile uint8_t diff = 0;
    for (size_t i = 0; i < n; ++i) diff |= (uint8_t)(left[i] ^ right[i]);
    return diff == 0 ? 1u : 0u;
#else
    return CRYPTO_memcmp(left, right, n) == 0 ? 1u : 0u;
#endif
}

#ifdef _WIN32
static int build_owner_only_sd(PSECURITY_DESCRIPTOR *out_sd) {
    *out_sd = NULL;
    HANDLE tok = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tok)) return 0;
    DWORD needed = 0;
    GetTokenInformation(tok, TokenUser, NULL, 0, &needed);
    if (!needed) { CloseHandle(tok); return 0; }
    PTOKEN_USER tu = (PTOKEN_USER)malloc(needed);
    if (!tu) { CloseHandle(tok); return 0; }
    int ok = 0;
    if (GetTokenInformation(tok, TokenUser, tu, needed, &needed)) {
        LPWSTR sid_str = NULL;
        if (ConvertSidToStringSidW(tu->User.Sid, &sid_str)) {
            wchar_t sddl[256];
            int n = _snwprintf(sddl, 256, L"D:P(A;;GA;;;%ls)", sid_str);
            if (n > 0 && n < 256 &&
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl, SDDL_REVISION_1, out_sd, NULL)) {
                ok = 1;
            }
            LocalFree(sid_str);
        }
    }
    free(tu);
    CloseHandle(tok);
    return ok;
}

static int ensure_private_dirs_w(const wchar_t *path, SECURITY_ATTRIBUTES *sa) {
    wchar_t buf[4096];
    size_t len = wcslen(path);
    if (!len || len >= 4096) return 0;
    wmemcpy(buf, path, len + 1);
    wchar_t *last = NULL;
    for (wchar_t *p = buf; *p; ++p) {
        if (*p == L'\\' || *p == L'/') last = p;
    }
    if (!last || last == buf) return 1;
    *last = 0;
    size_t start = 0;
    if (len >= 2 && buf[1] == L':') start = 2;
    for (size_t i = start; buf[i]; ++i) {
        if ((buf[i] == L'\\' || buf[i] == L'/') && i > start) {
            wchar_t saved = buf[i];
            buf[i] = 0;
            if (!CreateDirectoryW(buf, sa)) {
                DWORD err = GetLastError();
                if (err != ERROR_ALREADY_EXISTS) return 0;
                DWORD attr = GetFileAttributesW(buf);
                /* Allow redirected/OneDrive ancestor mount points; enforce strict reparse check on leaf. */
                if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_DIRECTORY)) return 0;
            }
            buf[i] = saved;
        }
    }
    if (!CreateDirectoryW(buf, sa)) {
        DWORD err = GetLastError();
        if (err != ERROR_ALREADY_EXISTS) return 0;
        DWORD attr = GetFileAttributesW(buf);
        if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_DIRECTORY) ||
            (attr & FILE_ATTRIBUTE_REPARSE_POINT)) return 0;
        if (sa && sa->lpSecurityDescriptor &&
            !SetFileSecurityW(buf, DACL_SECURITY_INFORMATION, sa->lpSecurityDescriptor)) return 0;
    }
    return 1;
}
#else
static int verify_owned_dir(const char *dir) {
    struct stat st;
    if (lstat(dir, &st) != 0) return 0;
    if (!S_ISDIR(st.st_mode) || st.st_uid != getuid()) return 0;
    return 1;
}

static int verify_ancestor_dir(const char *dir) {
    struct stat st;
    if (lstat(dir, &st) != 0) return 0;
    if (S_ISLNK(st.st_mode)) {
        /* Allow only root-owned OS directory symlinks (e.g. macOS /tmp -> private/tmp). */
        if (st.st_uid != 0) return 0;
        struct stat target;
        return stat(dir, &target) == 0 && S_ISDIR(target.st_mode);
    }
    return S_ISDIR(st.st_mode);
}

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
            if (mkdir(buf, 0700) != 0) {
                if (errno != EEXIST || !verify_ancestor_dir(buf)) return 0;
            }
            *p = '/';
        }
    }
    if (mkdir(buf, 0700) != 0) {
        if (errno != EEXIST || !verify_owned_dir(buf)) return 0;
        if (chmod(buf, 0700) != 0) return 0;
    }
    return 1;
}
#endif

uint32_t pc_browser_write_private_file(
    const uint8_t *path_in, size_t path_len,
    const uint8_t *data, size_t data_len
) {
    if (!path_len || path_len >= 4000 || memchr(path_in, 0, path_len) ||
        data_len > PC_BROWSER_PRIVATE_FILE_MAX) return 0;
#ifdef _WIN32
    wchar_t wpath[4096];
    int wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                                   (const char *)path_in, (int)path_len, wpath, 4095);
    if (wlen <= 0 || wlen >= 4000) return 0;
    wpath[wlen] = 0;
    PSECURITY_DESCRIPTOR sd = NULL;
    if (!build_owner_only_sd(&sd)) return 0;
    SECURITY_ATTRIBUTES sa = { sizeof(SECURITY_ATTRIBUTES), sd, FALSE };
    if (!ensure_private_dirs_w(wpath, &sa)) { LocalFree(sd); return 0; }
    uint8_t rnd[8];
    if (BCryptGenRandom(NULL, rnd, sizeof(rnd), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) {
        LocalFree(sd);
        return 0;
    }
    wchar_t wtmp[4096];
    int tn = _snwprintf(wtmp, 4096, L"%ls.tmp.%02x%02x%02x%02x%02x%02x%02x%02x", wpath,
                        rnd[0], rnd[1], rnd[2], rnd[3], rnd[4], rnd[5], rnd[6], rnd[7]);
    if (tn <= 0 || tn >= 4096) { LocalFree(sd); return 0; }
    HANDLE h = CreateFileW(wtmp, GENERIC_WRITE, 0, &sa, CREATE_NEW,
                           FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    LocalFree(sd);
    if (h == INVALID_HANDLE_VALUE) return 0;
    size_t off = 0;
    int ok = 1;
    while (off < data_len) {
        DWORD chunk = (data_len - off) > 0x40000000u ? 0x40000000u : (DWORD)(data_len - off);
        DWORD written = 0;
        if (!WriteFile(h, data + off, chunk, &written, NULL) || written == 0) {
            ok = 0;
            break;
        }
        off += (size_t)written;
    }
    if (ok && !FlushFileBuffers(h)) ok = 0;
    if (!CloseHandle(h)) ok = 0;
    if (!ok) {
        DeleteFileW(wtmp);
        return 0;
    }
    int moved = 0;
    for (int attempt = 0; attempt < 5; ++attempt) {
        if (MoveFileExW(wtmp, wpath, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
            moved = 1;
            break;
        }
        DWORD err = GetLastError();
        if (err != ERROR_SHARING_VIOLATION && err != ERROR_ACCESS_DENIED) break;
        Sleep(15u * (DWORD)(attempt + 1));
    }
    if (!moved) {
        DeleteFileW(wtmp);
        return 0;
    }
    return 1;
#else
    char path[4096];
    memcpy(path, path_in, path_len);
    path[path_len] = 0;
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
