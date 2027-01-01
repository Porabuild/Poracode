// Audited static OpenSSL 3 TLS 1.2/1.3 server and certificate fingerprint probe.
// UPSTREAM(blood/static-msvc-crt): Blood passes -fms-runtime-lib=dll for C objects.
#ifdef _WIN32
#undef _DLL
#endif
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <wincrypt.h>
static SRWLOCK g_tls_ctx_mu = SRWLOCK_INIT;
static void tls_lock(void) { AcquireSRWLockExclusive(&g_tls_ctx_mu); }
static void tls_unlock(void) { ReleaseSRWLockExclusive(&g_tls_ctx_mu); }
static uint64_t tls_now_ms(void) { return (uint64_t)GetTickCount64(); }
#else
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <netdb.h>
#include <poll.h>
#include <pthread.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
static pthread_mutex_t g_tls_ctx_mu = PTHREAD_MUTEX_INITIALIZER;
static void tls_lock(void) { pthread_mutex_lock(&g_tls_ctx_mu); }
static void tls_unlock(void) { pthread_mutex_unlock(&g_tls_ctx_mu); }
static uint64_t tls_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
}
#endif

extern void pc_hd_wsa_once(void);
extern int64_t pc_hd_tcp_connect_timeout(const uint8_t *host, size_t host_len, uint16_t port, int32_t timeout_ms);
extern int32_t pc_hd_tcp_set_timeout(int64_t fd, int32_t ms);

#include <openssl/bio.h>
#include <openssl/crypto.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <openssl/x509v3.h>

typedef struct {
    SSL_CTX *ctx;
    char fingerprint_hex[65];
} pc_tls_ctx;

static void bytes_to_hex(const uint8_t *src, size_t n, char *dst) {
    static const char *hex = "0123456789abcdef";
    for (size_t i = 0; i < n; ++i) {
        dst[i * 2] = hex[(src[i] >> 4) & 0xf];
        dst[i * 2 + 1] = hex[src[i] & 0xf];
    }
    dst[n * 2] = '\0';
}

static int cert_sha256_hex(X509 *cert, char out_hex[65]) {
    unsigned char digest[32];
    unsigned int dlen = 0;
    if (!cert || X509_digest(cert, EVP_sha256(), digest, &dlen) != 1 || dlen != 32) {
        return 0;
    }
    bytes_to_hex(digest, 32, out_hex);
    return 1;
}

static uint8_t *read_pem_file_all(const uint8_t *path, size_t path_len, size_t *out_len) {
    if (!path || path_len == 0 || path_len > 32767 || memchr(path, 0, path_len) != NULL) return NULL;
    const size_t max_pem = 4u * 1024u * 1024u;
#ifdef _WIN32
    int wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)path, (int)path_len, NULL, 0);
    if (wlen <= 0) return NULL;
    wchar_t *wpath = (wchar_t *)malloc(((size_t)wlen + 1) * sizeof(wchar_t));
    if (!wpath) return NULL;
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)path, (int)path_len, wpath, wlen);
    wpath[wlen] = 0;
    HANDLE h = CreateFileW(wpath, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    free(wpath);
    if (h == INVALID_HANDLE_VALUE) return NULL;
    LARGE_INTEGER sz;
    if (!GetFileSizeEx(h, &sz) || sz.QuadPart <= 0 || (uint64_t)sz.QuadPart > max_pem) {
        CloseHandle(h);
        return NULL;
    }
    size_t want = (size_t)sz.QuadPart;
    uint8_t *buf = (uint8_t *)malloc(want);
    if (!buf) { CloseHandle(h); return NULL; }
    size_t got_total = 0;
    while (got_total < want) {
        DWORD chunk = 0;
        DWORD req = (DWORD)((want - got_total) > 0x7fffffffu ? 0x7fffffffu : (want - got_total));
        if (!ReadFile(h, buf + got_total, req, &chunk, NULL) || chunk == 0) {
            free(buf);
            CloseHandle(h);
            return NULL;
        }
        got_total += (size_t)chunk;
    }
    CloseHandle(h);
    *out_len = got_total;
    return buf;
#else
    char *cpath = (char *)malloc(path_len + 1);
    if (!cpath) return NULL;
    memcpy(cpath, path, path_len);
    cpath[path_len] = '\0';
    int fd = open(cpath, O_RDONLY | O_CLOEXEC | O_NONBLOCK);
    free(cpath);
    if (fd < 0) return NULL;
    struct stat st;
    if (fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_size <= 0 || (uint64_t)st.st_size > max_pem) {
        close(fd);
        return NULL;
    }
    FILE *fp = fdopen(fd, "rb");
    if (!fp) { close(fd); return NULL; }
    size_t cap = 4096, len = 0;
    uint8_t *buf = (uint8_t *)malloc(cap);
    if (!buf) { fclose(fp); return NULL; }
    for (;;) {
        if (len == cap) {
            if (cap >= max_pem) {
                if (fgetc(fp) == EOF && !ferror(fp)) break;
                free(buf); fclose(fp); return NULL;
            }
            size_t next = cap * 2;
            if (next > max_pem) next = max_pem;
            uint8_t *grown = (uint8_t *)realloc(buf, next);
            if (!grown) { free(buf); fclose(fp); return NULL; }
            buf = grown;
            cap = next;
        }
        size_t n = fread(buf + len, 1, cap - len, fp);
        len += n;
        if (n == 0) {
            if (ferror(fp)) { free(buf); fclose(fp); return NULL; }
            break;
        }
    }
    fclose(fp);
    if (len == 0) { free(buf); return NULL; }
    *out_len = len;
    return buf;
#endif
}

static int load_cert_chain_and_key_mem(
    SSL_CTX *ctx,
    const uint8_t *cert_buf, size_t cert_n,
    const uint8_t *key_buf, size_t key_n
) {
    BIO *cbio = BIO_new_mem_buf(cert_buf, (int)cert_n);
    if (!cbio) return 0;
    X509 *leaf = PEM_read_bio_X509_AUX(cbio, NULL, NULL, NULL);
    if (!leaf || SSL_CTX_use_certificate(ctx, leaf) != 1) {
        if (leaf) X509_free(leaf);
        BIO_free(cbio);
        return 0;
    }
    X509_free(leaf);
    ERR_clear_error();
    for (;;) {
        X509 *ca = PEM_read_bio_X509(cbio, NULL, NULL, NULL);
        if (!ca) {
            unsigned long err = ERR_peek_last_error();
            if (ERR_GET_LIB(err) == ERR_LIB_PEM && ERR_GET_REASON(err) == PEM_R_NO_START_LINE) {
                ERR_clear_error();
                break;
            }
            BIO_free(cbio);
            return 0;
        }
        if (SSL_CTX_add_extra_chain_cert(ctx, ca) != 1) {
            X509_free(ca);
            BIO_free(cbio);
            return 0;
        }
    }
    BIO_free(cbio);

    BIO *kbio = BIO_new_mem_buf(key_buf, (int)key_n);
    if (!kbio) return 0;
    EVP_PKEY *pkey = PEM_read_bio_PrivateKey(kbio, NULL, NULL, NULL);
    BIO_free(kbio);
    if (!pkey) return 0;
    int ok = SSL_CTX_use_PrivateKey(ctx, pkey) == 1 && SSL_CTX_check_private_key(ctx) == 1;
    EVP_PKEY_free(pkey);
    return ok;
}

int64_t pc_hd_managed_tls_new(
    const uint8_t *cert_path, size_t cert_len,
    const uint8_t *key_path, size_t key_len
) {
    size_t cert_n = 0, key_n = 0;
    uint8_t *cert_buf = read_pem_file_all(cert_path, cert_len, &cert_n);
    uint8_t *key_buf = cert_buf ? read_pem_file_all(key_path, key_len, &key_n) : NULL;
    if (!cert_buf || !key_buf) {
        if (cert_buf) { OPENSSL_cleanse(cert_buf, cert_n); free(cert_buf); }
        if (key_buf) { OPENSSL_cleanse(key_buf, key_n); free(key_buf); }
        return 0;
    }

    SSL_CTX *ctx = SSL_CTX_new(TLS_server_method());
    pc_tls_ctx *wrap = NULL;
    if (ctx &&
        SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION) == 1 &&
        SSL_CTX_set_cipher_list(ctx, "ECDHE+AESGCM:ECDHE+CHACHA20:DHE+AESGCM:DHE+CHACHA20:!aNULL:!eNULL:!MD5:!DSS") == 1 &&
        load_cert_chain_and_key_mem(ctx, cert_buf, cert_n, key_buf, key_n) == 1) {
        // Server tolerates legacy clients that drop TCP without TLS close_notify;
        // HTTP framing checks request completeness. Clients enforce close_notify.
        SSL_CTX_set_options(ctx, SSL_OP_IGNORE_UNEXPECTED_EOF | SSL_OP_NO_RENEGOTIATION);
        wrap = calloc(1, sizeof(*wrap));
        if (wrap) {
            wrap->ctx = ctx;
            X509 *leaf = SSL_CTX_get0_certificate(ctx);
            if (!cert_sha256_hex(leaf, wrap->fingerprint_hex)) {
                free(wrap);
                wrap = NULL;
            }
        }
    }
    OPENSSL_cleanse(cert_buf, cert_n);
    OPENSSL_cleanse(key_buf, key_n);
    free(cert_buf);
    free(key_buf);
    if (!wrap) {
        if (ctx) SSL_CTX_free(ctx);
        return 0;
    }
    return (int64_t)(intptr_t)wrap;
}

// The standalone listener owns the primary context. Managed listeners
// have independent pins and may be closed in any order.
static pc_tls_ctx *primary;

int64_t pc_hd_tls_ctx_new(const uint8_t *cert, size_t cn, const uint8_t *key, size_t kn) {
    int64_t handle = pc_hd_managed_tls_new(cert, cn, key, kn);
    if (handle) {
        tls_lock();
        primary = (pc_tls_ctx *)(intptr_t)handle;
        tls_unlock();
    }
    return handle;
}

int32_t pc_hd_primary_fingerprint(uint8_t *out, size_t cap) {
    int32_t n = -1;
    tls_lock();
    if (primary && cap >= 64) {
        memcpy(out, primary->fingerprint_hex, 64);
        n = 64;
    }
    tls_unlock();
    return n;
}

void pc_hd_tls_ctx_free(int64_t handle) {
    tls_lock();
    if (primary == (pc_tls_ctx *)(intptr_t)handle) primary = NULL;
    tls_unlock();
    pc_tls_ctx *wrap = (pc_tls_ctx *)(intptr_t)handle;
    if (!wrap) return;
    if (wrap->ctx) SSL_CTX_free(wrap->ctx);
    free(wrap);
}

int32_t pc_hd_tls_ctx_fingerprint(int64_t handle, uint8_t *out, size_t cap) {
    pc_tls_ctx *wrap = (pc_tls_ctx *)(intptr_t)handle;
    if (!wrap || cap < 64) return -1;
    memcpy(out, wrap->fingerprint_hex, 64);
    return 64;
}

int64_t pc_hd_tls_accept(int64_t ctx_handle, int64_t fd) {
    pc_tls_ctx *wrap = (pc_tls_ctx *)(intptr_t)ctx_handle;
    if (!wrap || fd < 0) return 0;
    pc_hd_tcp_set_timeout(fd, 15000);
    SSL *ssl = SSL_new(wrap->ctx);
    if (!ssl) return 0;
    ERR_clear_error();
    SSL_set_fd(ssl, (int)fd);
    if (SSL_accept(ssl) != 1) {
        SSL_free(ssl);
        return 0;
    }
    return (int64_t)(intptr_t)ssl;
}

int32_t pc_hd_tls_pending(int64_t ssl_handle) {
    SSL *ssl = (SSL *)(intptr_t)ssl_handle;
    return ssl ? (int32_t)SSL_pending(ssl) : 0;
}

int64_t pc_hd_tls_read(int64_t ssl_handle, uint8_t *out, size_t cap) {
    SSL *ssl = (SSL *)(intptr_t)ssl_handle;
    if (!ssl || !out || cap == 0) return -1;
    int want = cap > 0x7fffffffu ? 0x7fffffff : (int)cap;
    for (;;) {
        ERR_clear_error();
        int n = SSL_read(ssl, out, want);
        if (n > 0) return (int64_t)n;
        int err = SSL_get_error(ssl, n);
        if (err == SSL_ERROR_ZERO_RETURN) return 0;
        if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) return -2;
        if (err == SSL_ERROR_SYSCALL) {
#ifdef _WIN32
            int werr = WSAGetLastError();
            if (werr == WSAETIMEDOUT || werr == WSAEWOULDBLOCK) return -2;
#else
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return -2;
#endif
        }
        return -1;
    }
}

static int parse_tls_host(const uint8_t *host, size_t host_len, char hbuf[256], const char **out_target, int *out_is_ip) {
    if (!host || host_len == 0 || host_len >= 256) return 0;
    if (memchr(host, 0, host_len) != NULL) return 0;
    memcpy(hbuf, host, host_len);
    hbuf[host_len] = '\0';
    char *target = hbuf;
    if (target[0] == '[' && host_len > 2 && target[host_len - 1] == ']') {
        target[host_len - 1] = '\0';
        target++;
    }
    struct in_addr v4;
    struct in6_addr v6;
    *out_is_ip = (inet_pton(AF_INET, target, &v4) == 1) || (inet_pton(AF_INET6, target, &v6) == 1);
    *out_target = target;
    return 1;
}

static SSL_CTX *g_verified_ctx = NULL;
static char *g_verified_extra_ca = NULL;
static SSL_CTX *g_unverified_ctx = NULL;

static SSL_CTX *build_verified_client_ctx(const char *extra) {
    SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
    if (!ctx) return NULL;
    if (SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION) != 1) {
        SSL_CTX_free(ctx);
        return NULL;
    }
    SSL_CTX_set_default_verify_paths(ctx);
#ifdef __APPLE__
    if (SSL_CTX_load_verify_locations(ctx, "/etc/ssl/cert.pem", NULL) != 1) ERR_clear_error();
#elif defined(_WIN32)
    HCERTSTORE hStore = CertOpenSystemStoreW(0, L"ROOT");
    if (hStore) {
        X509_STORE *xstore = SSL_CTX_get_cert_store(ctx);
        PCCERT_CONTEXT pCtx = NULL;
        while ((pCtx = CertEnumCertificatesInStore(hStore, pCtx)) != NULL) {
            const unsigned char *der = pCtx->pbCertEncoded;
            X509 *x = d2i_X509(NULL, &der, (long)pCtx->cbCertEncoded);
            if (x) {
                if (xstore) X509_STORE_add_cert(xstore, x);
                X509_free(x);
            }
        }
        CertCloseStore(hStore, 0);
        ERR_clear_error();
    }
#else
    static const char *const ca_bundles[] = {
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/pki/tls/certs/ca-bundle.crt",
        "/etc/ssl/ca-bundle.pem",
        "/etc/ssl/cert.pem",
    };
    for (size_t i = 0; i < sizeof(ca_bundles) / sizeof(ca_bundles[0]); ++i) {
        if (SSL_CTX_load_verify_locations(ctx, ca_bundles[i], NULL) == 1) break;
        ERR_clear_error();
    }
#endif
    if (extra && extra[0] != '\0') {
        if (SSL_CTX_load_verify_locations(ctx, extra, NULL) != 1) ERR_clear_error();
    }
    SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);
    return ctx;
}

static SSL_CTX *acquire_client_ctx(int verified) {
    tls_lock();
    SSL_CTX *out = NULL;
    if (!verified) {
        if (!g_unverified_ctx) {
            SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
            if (ctx && SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION) == 1) {
                SSL_CTX_set_verify(ctx, SSL_VERIFY_NONE, NULL);
                g_unverified_ctx = ctx;
            } else if (ctx) {
                SSL_CTX_free(ctx);
            }
        }
        if (g_unverified_ctx && SSL_CTX_up_ref(g_unverified_ctx) == 1) out = g_unverified_ctx;
    } else {
        const char *env = getenv("NODE_EXTRA_CA_CERTS");
        const char *cur = env ? env : "";
        const char *prev = g_verified_extra_ca ? g_verified_extra_ca : "";
        if (!g_verified_ctx || strcmp(cur, prev) != 0) {
            SSL_CTX *next = build_verified_client_ctx(cur);
            if (next) {
                char *dup = NULL;
                if (cur[0] != '\0') {
                    size_t n = strlen(cur);
                    dup = malloc(n + 1);
                    if (dup) memcpy(dup, cur, n + 1);
                }
                if (g_verified_ctx) SSL_CTX_free(g_verified_ctx);
                free(g_verified_extra_ca);
                g_verified_ctx = next;
                g_verified_extra_ca = dup;
            }
        }
        if (g_verified_ctx && SSL_CTX_up_ref(g_verified_ctx) == 1) out = g_verified_ctx;
    }
    tls_unlock();
    return out;
}

int64_t pc_hd_tls_write(int64_t ssl_handle, const uint8_t *data, size_t len) {
    SSL *ssl = (SSL *)(intptr_t)ssl_handle;
    if (!ssl || (len > 0 && !data)) return -1;
    if (len == 0) return 0;
    int want = len > 0x7fffffffu ? 0x7fffffff : (int)len;
    int fd = SSL_get_fd(ssl);
    uint64_t timeout_ms = 5000ULL;
    if (fd >= 0) {
#ifdef _WIN32
        DWORD tv = 0;
        int tv_len = (int)sizeof(tv);
        if (getsockopt((SOCKET)fd, SOL_SOCKET, SO_SNDTIMEO, (char *)&tv, &tv_len) == 0 && tv > 0) {
            timeout_ms = (uint64_t)tv;
        }
#else
        struct timeval tv;
        socklen_t tv_len = (socklen_t)sizeof(tv);
        if (getsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, &tv_len) == 0) {
            uint64_t cfg = (uint64_t)tv.tv_sec * 1000ULL + (uint64_t)(tv.tv_usec / 1000);
            if (cfg > 0) timeout_ms = cfg;
        }
#endif
    }
    if (timeout_ms < 1000ULL) timeout_ms = 1000ULL;
    if (timeout_ms > 60000ULL) timeout_ms = 60000ULL;
    uint64_t deadline = tls_now_ms() + timeout_ms;
    for (;;) {
        ERR_clear_error();
        int n = SSL_write(ssl, data, want);
        if (n > 0) return (int64_t)n;
        int err = SSL_get_error(ssl, n);
        int wait_events = 0;
        if (err == SSL_ERROR_WANT_WRITE) {
            wait_events = 2;
        } else if (err == SSL_ERROR_WANT_READ) {
            wait_events = 1;
        } else {
            // Never retry SSL_write after SSL_ERROR_SYSCALL or SSL_ERROR_SSL.
            return -1;
        }
        uint64_t now = tls_now_ms();
        if (fd < 0 || now >= deadline) return -1;
        uint64_t rem = deadline - now;
        int slice_ms = rem > 100ULL ? 100 : (int)rem;
#ifdef _WIN32
        WSAPOLLFD pfd;
        pfd.fd = (SOCKET)fd;
        pfd.events = wait_events == 1 ? POLLIN : POLLOUT;
        pfd.revents = 0;
        int prc = WSAPoll(&pfd, 1, slice_ms);
        if (prc < 0) return -1;
        if (prc > 0 && (pfd.revents & (POLLERR | POLLHUP | POLLNVAL))) return -1;
#else
        struct pollfd pfd;
        pfd.fd = fd;
        pfd.events = wait_events == 1 ? POLLIN : POLLOUT;
        pfd.revents = 0;
        int prc = poll(&pfd, 1, slice_ms);
        if (prc < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (prc > 0 && (pfd.revents & (POLLERR | POLLHUP | POLLNVAL))) return -1;
#endif
    }
}

void pc_hd_tls_free(int64_t ssl_handle) {
    SSL *ssl = (SSL *)(intptr_t)ssl_handle;
    if (!ssl) return;
    SSL_shutdown(ssl);
    SSL_free(ssl);
}

int32_t pc_hd_tls_fingerprint_pem(const uint8_t *pem, size_t pem_len, uint8_t *out, size_t cap) {
    if (!pem || pem_len == 0 || cap < 64) return -1;
    BIO *bio = BIO_new_mem_buf(pem, (int)pem_len);
    if (!bio) return -1;
    X509 *cert = PEM_read_bio_X509(bio, NULL, NULL, NULL);
    BIO_free(bio);
    if (!cert) return -1;
    char hex[65];
    int ok = cert_sha256_hex(cert, hex);
    X509_free(cert);
    if (!ok) return -1;
    memcpy(out, hex, 64);
    return 64;
}

int32_t pc_hd_tls_probe(
    const uint8_t *host, size_t host_len, uint16_t port,
    int32_t timeout_ms, uint8_t *out, size_t cap
) {
    pc_hd_wsa_once();
    if (!out || cap < 64 || port == 0) return -1;
    char hbuf[256];
    const char *target = NULL;
    int is_ip = 0;
    if (!parse_tls_host(host, host_len, hbuf, &target, &is_ip)) return -1;
    int eff_to = timeout_ms > 0 ? timeout_ms : 5000;
    int64_t fd64 = pc_hd_tcp_connect_timeout((const uint8_t *)target, strlen(target), port, eff_to);
    if (fd64 < 0) return -1;

    SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
    if (!ctx) {
#ifdef _WIN32
        closesocket((SOCKET)fd64);
#else
        close((int)fd64);
#endif
        return -1;
    }
    if (SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION) != 1) {
        SSL_CTX_free(ctx);
#ifdef _WIN32
        closesocket((SOCKET)fd64);
#else
        close((int)fd64);
#endif
        return -1;
    }
    SSL_CTX_set_options(ctx, SSL_OP_IGNORE_UNEXPECTED_EOF);
    // Probe explicitly inspects the presented leaf cert fingerprint for pinning.
    SSL_CTX_set_verify(ctx, SSL_VERIFY_NONE, NULL);
    SSL *ssl = SSL_new(ctx);
    int ok = 0;
    if (ssl) {
        ERR_clear_error();
        if (!is_ip) SSL_set_tlsext_host_name(ssl, target);
        SSL_set_fd(ssl, (int)fd64);
        if (SSL_connect(ssl) == 1) {
            X509 *peer = SSL_get1_peer_certificate(ssl);
            if (peer) {
                char hex[65];
                ok = cert_sha256_hex(peer, hex);
                X509_free(peer);
                if (ok) memcpy(out, hex, 64);
            }
        }
        SSL_free(ssl);
    }
    SSL_CTX_free(ctx);
#ifdef _WIN32
    closesocket((SOCKET)fd64);
#else
    close((int)fd64);
#endif
    return ok ? 64 : -1;
}

int64_t pc_hd_tls_client_connect(
    int64_t fd,
    const uint8_t *host, size_t host_len,
    int32_t verify_ca,
    const uint8_t *expected_fp, size_t expected_fp_len
) {
    if (fd < 0) return 0;
    if (expected_fp_len != 0 && expected_fp_len != 64) return 0;
    if (expected_fp_len == 64 && !expected_fp) return 0;

    char hbuf[256];
    const char *target = NULL;
    int is_ip = 0;
    if (!parse_tls_host(host, host_len, hbuf, &target, &is_ip)) return 0;

    int pinning = (expected_fp_len == 64);
    SSL_CTX *ctx = acquire_client_ctx(!pinning && verify_ca != 0);
    if (!ctx) return 0;

    SSL *ssl = SSL_new(ctx);
    SSL_CTX_free(ctx);
    if (!ssl) return 0;

    if (!is_ip) {
        SSL_set_tlsext_host_name(ssl, target);
    }
    if (!pinning && verify_ca != 0) {
        if (is_ip) {
            X509_VERIFY_PARAM *param = SSL_get0_param(ssl);
            if (!param || X509_VERIFY_PARAM_set1_ip_asc(param, target) != 1) {
                SSL_free(ssl);
                return 0;
            }
        } else if (SSL_set1_host(ssl, target) != 1) {
            SSL_free(ssl);
            return 0;
        }
    }

    SSL_set_fd(ssl, (int)fd);
    if (SSL_connect(ssl) != 1) {
        SSL_free(ssl);
        return 0;
    }

    if (pinning) {
        X509 *peer = SSL_get1_peer_certificate(ssl);
        if (!peer) {
            SSL_shutdown(ssl);
            SSL_free(ssl);
            return -2;
        }
        char hex[65];
        int ok = cert_sha256_hex(peer, hex);
        X509_free(peer);
        if (!ok || CRYPTO_memcmp(hex, expected_fp, 64) != 0) {
            SSL_shutdown(ssl);
            SSL_free(ssl);
            return -2;
        }
    }
    return (int64_t)(intptr_t)ssl;
}

// SSL_new takes a reference to the context. The control loop owns each
// SSL connection until close and retries WANT_READ/WANT_WRITE on later turns.
int64_t pc_hd_tls_begin(int64_t ctx_handle, int64_t fd) {
    pc_tls_ctx *wrap = (pc_tls_ctx *)(intptr_t)ctx_handle;
    SSL *ssl = wrap ? SSL_new(wrap->ctx) : NULL;
    if (!ssl || !SSL_set_fd(ssl, (int)fd)) { SSL_free(ssl); return 0; }
    SSL_set_mode(ssl, SSL_MODE_ENABLE_PARTIAL_WRITE | SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER);
    SSL_set_accept_state(ssl);
    return (int64_t)(intptr_t)ssl;
}

int32_t pc_hd_tls_step(int64_t handle) {
    SSL *ssl = (SSL *)(intptr_t)handle;
    if (!ssl) return -1;
    ERR_clear_error();
    int rc = SSL_accept(ssl);
    if (rc == 1) return 1;
    int err = SSL_get_error(ssl, rc);
    return (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) ? 0 : -1;
}

int64_t pc_hd_tls_try_write(int64_t handle, const uint8_t *data, size_t n) {
    SSL *ssl = (SSL *)(intptr_t)handle;
    if (!ssl || (n && !data)) return -1;
    if (!n) return 0;
    ERR_clear_error();
    int rc = SSL_write(ssl, data, n > 0x7fffffffu ? 0x7fffffff : (int)n);
    if (rc > 0) return rc;
    int err = SSL_get_error(ssl, rc);
    return (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) ? -2 : -1;
}
