// Audited static OpenSSL 3 TLS 1.2/1.3 server and certificate fingerprint probe.
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#endif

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

int64_t pc_hd_tls_ctx_new(
    const uint8_t *cert_path, size_t cert_len,
    const uint8_t *key_path, size_t key_len
) {
    char *cpath = malloc(cert_len + 1);
    char *kpath = malloc(key_len + 1);
    if (!cpath || !kpath) { free(cpath); free(kpath); return 0; }
    memcpy(cpath, cert_path, cert_len); cpath[cert_len] = '\0';
    memcpy(kpath, key_path, key_len); kpath[key_len] = '\0';

    SSL_CTX *ctx = SSL_CTX_new(TLS_server_method());
    pc_tls_ctx *wrap = NULL;
    if (ctx &&
        SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION) == 1 &&
        SSL_CTX_use_certificate_chain_file(ctx, cpath) == 1 &&
        SSL_CTX_use_PrivateKey_file(ctx, kpath, SSL_FILETYPE_PEM) == 1 &&
        SSL_CTX_check_private_key(ctx) == 1) {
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
    free(cpath);
    free(kpath);
    if (!wrap) {
        if (ctx) SSL_CTX_free(ctx);
        return 0;
    }
    return (int64_t)(intptr_t)wrap;
}

void pc_hd_tls_ctx_free(int64_t handle) {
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
    SSL *ssl = SSL_new(wrap->ctx);
    if (!ssl) return 0;
    SSL_set_fd(ssl, (int)fd);
    if (SSL_accept(ssl) != 1) {
        SSL_free(ssl);
        return 0;
    }
    return (int64_t)(intptr_t)ssl;
}

int64_t pc_hd_tls_read(int64_t ssl_handle, uint8_t *out, size_t cap) {
    SSL *ssl = (SSL *)(intptr_t)ssl_handle;
    if (!ssl || cap == 0) return -1;
    int n = SSL_read(ssl, out, (int)cap);
    if (n > 0) return (int64_t)n;
    int err = SSL_get_error(ssl, n);
    if (err == SSL_ERROR_ZERO_RETURN) return 0;
    if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) return -2;
    if (err == SSL_ERROR_SYSCALL) {
#ifdef _WIN32
        int werr = WSAGetLastError();
        if (werr == WSAETIMEDOUT || werr == WSAEWOULDBLOCK) return -2;
#else
        if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return -2;
#endif
    }
    return -1;
}

int64_t pc_hd_tls_write(int64_t ssl_handle, const uint8_t *data, size_t len) {
    SSL *ssl = (SSL *)(intptr_t)ssl_handle;
    if (!ssl) return -1;
    int n = SSL_write(ssl, data, (int)len);
    return n > 0 ? (int64_t)n : -1;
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
    if (!host || host_len == 0 || host_len >= 256 || cap < 64) return -1;
    char hbuf[256];
    memcpy(hbuf, host, host_len);
    hbuf[host_len] = '\0';
    char pbuf[16];
    int pn = 0;
    unsigned v = port;
    if (v == 0) return -1;
    char tmp[16];
    while (v > 0) { tmp[pn++] = (char)('0' + (v % 10)); v /= 10; }
    for (int i = 0; i < pn; ++i) pbuf[i] = tmp[pn - 1 - i];
    pbuf[pn] = '\0';

    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    if (getaddrinfo(hbuf, pbuf, &hints, &res) != 0 || !res) return -1;

    int fd = -1;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        fd = (int)socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd < 0) continue;
#ifdef _WIN32
        DWORD tv = timeout_ms > 0 ? (DWORD)timeout_ms : 5000;
        setsockopt((SOCKET)fd, SOL_SOCKET, SO_RCVTIMEO, (const char *)&tv, sizeof(tv));
        setsockopt((SOCKET)fd, SOL_SOCKET, SO_SNDTIMEO, (const char *)&tv, sizeof(tv));
#else
        struct timeval tv = {timeout_ms / 1000, (timeout_ms % 1000) * 1000};
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
#endif
        if (connect(fd, ai->ai_addr, (socklen_t)ai->ai_addrlen) == 0) break;
#ifdef _WIN32
        closesocket((SOCKET)fd);
#else
        close(fd);
#endif
        fd = -1;
    }
    freeaddrinfo(res);
    if (fd < 0) return -1;

    SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
    if (!ctx) {
#ifdef _WIN32
        closesocket((SOCKET)fd);
#else
        close(fd);
#endif
        return -1;
    }
    // Probe explicitly inspects the presented leaf cert fingerprint for pinning.
    SSL_CTX_set_verify(ctx, SSL_VERIFY_NONE, NULL);
    SSL *ssl = SSL_new(ctx);
    int ok = 0;
    if (ssl) {
        SSL_set_tlsext_host_name(ssl, hbuf);
        SSL_set_fd(ssl, fd);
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
    closesocket((SOCKET)fd);
#else
    close(fd);
#endif
    return ok ? 64 : -1;
}

int64_t pc_hd_tls_client_connect(
    int64_t fd,
    const uint8_t *host, size_t host_len,
    int32_t verify_ca,
    const uint8_t *expected_fp, size_t expected_fp_len
) {
    if (fd < 0 || !host || host_len == 0 || host_len >= 256) return 0;
    if (expected_fp_len != 0 && expected_fp_len != 64) return 0;
    if (expected_fp_len == 64 && !expected_fp) return 0;

    char hbuf[256];
    memcpy(hbuf, host, host_len);
    hbuf[host_len] = '\0';
    char *target = hbuf;
    if (target[0] == '[' && host_len > 2 && target[host_len - 1] == ']') {
        target[host_len - 1] = '\0';
        target++;
    }
    struct in_addr v4;
    struct in6_addr v6;
    int is_ip = (inet_pton(AF_INET, target, &v4) == 1) || (inet_pton(AF_INET6, target, &v6) == 1);

    SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
    if (!ctx) return 0;
    if (SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION) != 1) {
        SSL_CTX_free(ctx);
        return 0;
    }

    int pinning = (expected_fp_len == 64);
    if (pinning || verify_ca == 0) {
        SSL_CTX_set_verify(ctx, SSL_VERIFY_NONE, NULL);
    } else {
        SSL_CTX_set_default_verify_paths(ctx);
#ifdef __APPLE__
        if (SSL_CTX_load_verify_locations(ctx, "/etc/ssl/cert.pem", NULL) != 1) {
            ERR_clear_error();
        }
#endif
        const char *extra = getenv("NODE_EXTRA_CA_CERTS");
        if (extra && extra[0] != '\0') {
            if (SSL_CTX_load_verify_locations(ctx, extra, NULL) != 1) {
                ERR_clear_error();
            }
        }
        SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);
    }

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
